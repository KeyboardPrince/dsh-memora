#!/usr/bin/env python3
"""
Local RTX 4050 (6 GB VRAM) fine-tuning & calibrated QUInt8 ONNX export script
for the dsh-memora 12L x 384d bilingual Cross-Encoder (~35.8 MB Q8).

Backbone: cross-encoder/mmarco-mMiniLMv2-L12-H384-v1 (true multilingual CE,
12 layers kept intact, original 2-layer [CLS] classifier preserved, word_embeddings
pruned 100% exactly to our 35,008-token ZH/EN v3 vocabulary and frozen).

Usage:
  & 'C:\\Users\\Administrator\\.cache\\dsh-memora-venv\\Scripts\\python.exe' -u scripts/training/train-micro-ce-local.py ^
      --synth "C:\\Users\\Administrator\\Downloads\\models\\ce_synth.clean.jsonl" ^
      --teacher-cache "C:\\Users\\Administrator\\Downloads\\models\\micro_ce_6L_work\\train_groups_teacher_scored.jsonl" ^
      --work-dir "C:\\Users\\Administrator\\Downloads\\models\\micro_ce_12L_work" ^
      --export-dir "C:\\Users\\Administrator\\Downloads\\models\\micro_ce_12L_q8"
"""
import argparse
import json
import math
import os
import random
import time
from pathlib import Path

os.environ.setdefault("HF_ENDPOINT", "https://hf-mirror.com")
os.environ.setdefault("TOKENIZERS_PARALLELISM", "false")

import numpy as np
import onnx
import onnxruntime as ort
import torch
import torch.nn as nn
import torch.nn.functional as F
from onnxruntime.quantization import QuantType, quantize_dynamic
from scipy.optimize import minimize_scalar
from torch.utils.data import DataLoader, Dataset
from transformers import (
    AutoConfig,
    AutoModelForSequenceClassification,
    AutoTokenizer,
    get_cosine_schedule_with_warmup,
)

BASE_CE_MODEL = "cross-encoder/mmarco-mMiniLMv2-L12-H384-v1"
V3_TOKENIZER_REPO = "asuka812378/bilingual-e5-small-zh-en-v3"


class GroupDataset(Dataset):
    def __init__(self, groups):
        self.groups = groups

    def __len__(self):
        return len(self.groups)

    def __getitem__(self, idx):
        return self.groups[idx]


class CalibratedCEExportWrapper(nn.Module):
    """Bakes threshold alignment (raw_logits - logit(th_opt)) / T_cal into ONNX so runtime prob=0.5 == th_opt."""

    def __init__(self, core, bias_shift: float, inv_temp: float):
        super().__init__()
        self.core = core
        self.register_buffer("bias_shift", torch.tensor(bias_shift, dtype=torch.float32))
        self.register_buffer("inv_temp", torch.tensor(inv_temp, dtype=torch.float32))

    def forward(self, input_ids, attention_mask):
        out = self.core(input_ids=input_ids, attention_mask=attention_mask)
        return (out.logits - self.bias_shift) * self.inv_temp


def load_teacher_map(teacher_cache: Path):
    """Optional map (query, doc) -> teacher_logit purely to filter extreme mislabeled positives (< -6.0)."""
    m = {}
    if not teacher_cache or not teacher_cache.exists():
        return m
    with teacher_cache.open("r", encoding="utf-8") as f:
        for line in f:
            if not line.strip():
                continue
            g = json.loads(line)
            q = g.get("query", "")
            for c in g.get("candidates", []):
                if "teacher_logit" in c:
                    m[(q, c["doc"])] = float(c["teacher_logit"])
    return m


def load_clean_synth_groups(path: Path, teacher_map: dict):
    groups = []
    dropped_extreme = 0
    with path.open("r", encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if not line:
                continue
            g = json.loads(line)
            cands = g.get("candidates") or []
            if not g.get("query") or len(cands) < 2:
                continue
            # Filter only extreme mislabeled positives (teacher_logit < -6.0); keep hard paraphrases intact!
            bad_pos = False
            for c in cands:
                if c.get("label") == 1:
                    tl = teacher_map.get((g["query"], c["doc"]))
                    if tl is not None and tl < -6.0:
                        bad_pos = True
                        break
            if bad_pos:
                dropped_extreme += 1
                continue
            groups.append(g)
    return groups, dropped_extreme


def build_pruned_l12_ce(tokenizer_dir=None, init_checkpoint=None):
    v3_tok = AutoTokenizer.from_pretrained(tokenizer_dir or V3_TOKENIZER_REPO)
    if init_checkpoint:
        # Warm-start: build the pruned 12L student directly from a local export config,
        # avoiding any base-model download; weights come from --init-checkpoint.
        pruned_cfg = AutoConfig.from_pretrained(tokenizer_dir or V3_TOKENIZER_REPO)
        pruned_cfg.vocab_size = len(v3_tok)
        pruned_cfg.num_labels = 1
        pruned_cfg.id2label = {0: "LABEL_0"}
        pruned_cfg.label2id = {"LABEL_0": 0}
        pruned_cfg._attn_implementation = "eager"
        student = AutoModelForSequenceClassification.from_config(pruned_cfg)
        print(f"Built local student config from {tokenizer_dir} for warm start")
        return student, pruned_cfg, v3_tok
    base_tok = AutoTokenizer.from_pretrained(BASE_CE_MODEL)
    base_model = AutoModelForSequenceClassification.from_pretrained(BASE_CE_MODEL, dtype=torch.float32)

    v3_vocab = v3_tok.get_vocab()
    base_vocab = base_tok.get_vocab()
    new_vocab_size = len(v3_vocab)

    old_emb = base_model.roberta.embeddings.word_embeddings.weight.data
    new_emb = torch.zeros((new_vocab_size, old_emb.shape[1]), dtype=old_emb.dtype)
    unk_id = base_tok.unk_token_id if base_tok.unk_token_id is not None else 3
    matched = 0
    for tok_str, new_id in v3_vocab.items():
        if tok_str in base_vocab:
            matched += 1
        new_emb[new_id] = old_emb[base_vocab.get(tok_str, unk_id)]
    print(f"Vocab pruned: {new_vocab_size} tokens ({matched}/{new_vocab_size} exact matched from {BASE_CE_MODEL})")

    pruned_cfg = AutoConfig.from_pretrained(BASE_CE_MODEL)
    pruned_cfg.vocab_size = new_vocab_size
    pruned_cfg.num_labels = 1
    pruned_cfg.id2label = {0: "LABEL_0"}
    pruned_cfg.label2id = {"LABEL_0": 0}
    pruned_cfg._attn_implementation = "eager"

    student = AutoModelForSequenceClassification.from_config(pruned_cfg)
    # Copy all pretrained weights except word_embeddings (preserving all 12 layers + original 2-layer classifier!)
    src_sd = base_model.state_dict()
    src_sd["roberta.embeddings.word_embeddings.weight"] = new_emb
    missing, unexpected = student.load_state_dict(src_sd, strict=False)
    print(f"Loaded pretrained L12 CE state (missing={len(missing)}, unexpected={len(unexpected)})")
    del base_model
    return student, pruned_cfg, v3_tok


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--synth", required=True)
    parser.add_argument("--tokenizer-dir", default="")
    parser.add_argument("--init-checkpoint", default="")
    parser.add_argument("--teacher-cache", default="")
    parser.add_argument("--work-dir", required=True)
    parser.add_argument("--export-dir", required=True)
    parser.add_argument("--epochs", type=int, default=6)
    parser.add_argument("--max-len", type=int, default=160)
    parser.add_argument("--pos-weight", type=float, default=3.0)
    parser.add_argument("--seed", type=int, default=42)
    args = parser.parse_args()

    assert torch.cuda.is_available(), "CUDA GPU required!"
    print(
        f"GPU: {torch.cuda.get_device_name(0)} ({torch.cuda.get_device_properties(0).total_memory / 1e9:.2f} GB)"
    )

    random.seed(args.seed)
    np.random.seed(args.seed)
    torch.manual_seed(args.seed)
    torch.cuda.manual_seed_all(args.seed)

    work_dir = Path(args.work_dir)
    export_dir = Path(args.export_dir)
    onnx_dir = export_dir / "onnx"
    work_dir.mkdir(parents=True, exist_ok=True)
    onnx_dir.mkdir(parents=True, exist_ok=True)

    teacher_map = load_teacher_map(Path(args.teacher_cache)) if args.teacher_cache else {}
    groups, dropped_extreme = load_clean_synth_groups(Path(args.synth), teacher_map)
    print(f"Loaded {len(groups)} clean synthetic groups (dropped {dropped_extreme} extreme teacher<-6 positives)")

    # Stratified split by domain/group (85% train, 15% val for reliable threshold calibration)
    random.shuffle(groups)
    val_n = max(180, int(len(groups) * 0.15))
    val_groups = groups[:val_n]
    train_groups = groups[val_n:]
    print(
        f"Split: train={len(train_groups)} groups (allNeg={sum(1 for g in train_groups if g.get('all_negative'))}) "
        f"| val={len(val_groups)} groups (allNeg={sum(1 for g in val_groups if g.get('all_negative'))})"
    )

    student, stu_cfg, v3_tok = build_pruned_l12_ce(args.tokenizer_dir, args.init_checkpoint)
    if args.init_checkpoint:
        init_sd = torch.load(args.init_checkpoint, map_location="cpu", weights_only=True)
        missing, unexpected = student.load_state_dict(init_sd, strict=False)
        print(f"Warm-start from {args.init_checkpoint} (missing={len(missing)}, unexpected={len(unexpected)})")
    # Freeze word_embeddings to protect pretrained bilingual alignment
    student.roberta.embeddings.word_embeddings.weight.requires_grad = False
    student = student.cuda()
    trainable_m = sum(p.numel() for p in student.parameters() if p.requires_grad) / 1e6
    total_m = sum(p.numel() for p in student.parameters()) / 1e6
    print(f"Student params: total={total_m:.2f}M, trainable={trainable_m:.2f}M (word_embeddings frozen)")

    def collate_groups(batch_groups):
        qs, ds, labels, slices, all_negs = [], [], [], [], []
        offset = 0
        for g in batch_groups:
            cands = g["candidates"]
            for c in cands:
                qs.append(g["query"])
                ds.append(c["doc"])
                labels.append(float(c["label"]))
            slices.append((offset, offset + len(cands)))
            all_negs.append(bool(g.get("all_negative")))
            offset += len(cands)
        enc = v3_tok(
            qs,
            ds,
            padding=True,
            truncation=True,
            max_length=args.max_len,
            return_tensors="pt",
        )
        return {
            "input_ids": enc["input_ids"],
            "attention_mask": enc["attention_mask"],
            "labels": torch.tensor(labels, dtype=torch.float32),
            "slices": slices,
            "all_negs": all_negs,
        }

    train_loader = DataLoader(GroupDataset(train_groups), batch_size=8, shuffle=True, collate_fn=collate_groups)
    val_loader = DataLoader(GroupDataset(val_groups), batch_size=16, shuffle=False, collate_fn=collate_groups)

    # Layer-wise discriminative learning rates (2e-6 -> 6e-6 -> 1.2e-5 -> 2e-5)
    param_groups = [
        {"params": [p for n, p in student.roberta.embeddings.named_parameters() if p.requires_grad], "lr": 2e-6},
        {"params": [p for i in range(0, 4) for p in student.roberta.encoder.layer[i].parameters()], "lr": 2e-6},
        {"params": [p for i in range(4, 8) for p in student.roberta.encoder.layer[i].parameters()], "lr": 6e-6},
        {"params": [p for i in range(8, 12) for p in student.roberta.encoder.layer[i].parameters()], "lr": 1.2e-5},
        {"params": list(student.classifier.parameters()), "lr": 2e-5},
    ]
    optimizer = torch.optim.AdamW(param_groups, weight_decay=0.01)
    total_steps = len(train_loader) * args.epochs
    scheduler = get_cosine_schedule_with_warmup(optimizer, int(total_steps * 0.06), total_steps)
    scaler = torch.amp.GradScaler("cuda")
    pos_weight_t = torch.tensor([args.pos_weight], device="cuda", dtype=torch.float32)

    def evaluate_val(model):
        model.eval()
        all_logits, all_labels, all_neg_max = [], [], []
        pos_hit_top1, pos_groups = 0, 0
        with torch.no_grad():
            for batch in val_loader:
                with torch.amp.autocast("cuda", dtype=torch.float16):
                    logits = (
                        model(
                            input_ids=batch["input_ids"].cuda(),
                            attention_mask=batch["attention_mask"].cuda(),
                        )
                        .logits.squeeze(-1)
                        .float()
                        .cpu()
                    )
                labels = batch["labels"]
                all_logits.extend(logits.tolist())
                all_labels.extend(labels.tolist())
                for (s, e), is_all_neg in zip(batch["slices"], batch["all_negs"]):
                    gl, gy = logits[s:e], labels[s:e]
                    if is_all_neg:
                        all_neg_max.append(gl.max().item())
                    elif gy.sum().item() > 0:
                        pos_groups += 1
                        if gy[gl.argmax()].item() == 1.0:
                            pos_hit_top1 += 1
        logits_t = torch.tensor(all_logits)
        labels_t = torch.tensor(all_labels)
        probs = torch.sigmoid(logits_t)
        pos_r = (probs[labels_t == 1] >= 0.5).float().mean().item()
        neg_fp = (probs[labels_t == 0] >= 0.5).float().mean().item()
        all_neg_fp = sum(1 for x in all_neg_max if torch.sigmoid(torch.tensor(x)).item() >= 0.5) / max(1, len(all_neg_max))
        return {
            "top1": pos_hit_top1 / max(1, pos_groups),
            "pos_recall": pos_r,
            "neg_fp": neg_fp,
            "all_neg_fp": all_neg_fp,
            "logits": logits_t.numpy(),
            "labels": labels_t.numpy(),
            "all_neg_max": np.array(all_neg_max, dtype=np.float32),
        }

    # Zero-shot baseline before epoch 1
    zs = evaluate_val(student)
    print(
        f"Zero-shot val | top1={zs['top1']*100:.1f}% | pos@0.5={zs['pos_recall']*100:.1f}% "
        f"| negFP@0.5={zs['neg_fp']*100:.1f}% | allNegFP@0.5={zs['all_neg_fp']*100:.1f}%",
        flush=True,
    )

    best_ckpt = work_dir / "best_micro_ce_12L.pt"
    best_score = -1e9

    for ep in range(1, args.epochs + 1):
        student.train()
        ep_loss = 0.0
        t0 = time.time()
        for batch in train_loader:
            optimizer.zero_grad()
            input_ids = batch["input_ids"].cuda()
            attention_mask = batch["attention_mask"].cuda()
            labels = batch["labels"].cuda()

            with torch.amp.autocast("cuda", dtype=torch.float16):
                logits = student(input_ids=input_ids, attention_mask=attention_mask).logits.squeeze(-1)
                loss_bce = F.binary_cross_entropy_with_logits(logits, labels, pos_weight=pos_weight_t)

                ce_losses = []
                for (s, e), is_all_neg in zip(batch["slices"], batch["all_negs"]):
                    if is_all_neg or (e - s) < 2:
                        continue
                    gl, gy = logits[s:e], labels[s:e]
                    pos_idx = torch.where(gy == 1.0)[0]
                    if len(pos_idx) == 1:
                        ce_losses.append(F.cross_entropy(gl.unsqueeze(0), pos_idx))
                loss_list = torch.stack(ce_losses).mean() if ce_losses else torch.tensor(0.0, device="cuda")
                loss = loss_bce + 0.5 * loss_list

            scaler.scale(loss).backward()
            scaler.unscale_(optimizer)
            torch.nn.utils.clip_grad_norm_(student.parameters(), 1.0)
            scaler.step(optimizer)
            scaler.update()
            scheduler.step()
            ep_loss += loss.item()

        m = evaluate_val(student)
        score = m["top1"] + m["pos_recall"] - 2.0 * m["all_neg_fp"] - 2.0 * m["neg_fp"]
        print(
            f"Epoch {ep}/{args.epochs} ({time.time()-t0:.1f}s) | loss={ep_loss/len(train_loader):.4f} "
            f"| top1={m['top1']*100:.1f}% | pos@0.5={m['pos_recall']*100:.1f}% "
            f"| negFP@0.5={m['neg_fp']*100:.1f}% | allNegFP@0.5={m['all_neg_fp']*100:.1f}% | score={score:.3f}",
            flush=True,
        )
        if score > best_score:
            best_score = score
            torch.save(student.state_dict(), best_ckpt)
            print(f"  -> saved best checkpoint: {best_ckpt}", flush=True)

    # Load best & calibrate optimal threshold th_opt aligned to 0.5 + smooth T_cal
    student.load_state_dict(torch.load(best_ckpt, map_location="cuda", weights_only=True))
    val_m = evaluate_val(student)
    v_logits = val_m["logits"]
    v_labels = val_m["labels"]
    v_all_neg_max = val_m["all_neg_max"]

    # Search best logit threshold th_logit directly on val set
    best_th_logit = 0.0
    best_th_obj = -1e9
    for th_l in np.linspace(-3.0, 3.0, 121):
        pos_r = float((v_logits[v_labels == 1] >= th_l).mean())
        neg_fp = float((v_logits[v_labels == 0] >= th_l).mean())
        all_neg_fp = float((v_all_neg_max >= th_l).mean()) if len(v_all_neg_max) else 0.0
        obj = pos_r - 2.0 * neg_fp - 1.5 * all_neg_fp
        if obj > best_th_obj:
            best_th_obj = obj
            best_th_logit = float(th_l)

    shifted = v_logits - best_th_logit

    def nll_temp(T):
        return F.binary_cross_entropy_with_logits(
            torch.tensor(shifted / T, dtype=torch.float32),
            torch.tensor(v_labels, dtype=torch.float32),
        ).item()

    opt = minimize_scalar(nll_temp, bounds=(0.5, 3.0), method="bounded")
    t_cal = float(opt.x)
    print(f"Calibration: best_th_logit={best_th_logit:+.4f} (aligned to 0.5), T_cal={t_cal:.4f}")
    cal_probs = 1.0 / (1.0 + np.exp(-(shifted / t_cal)))
    cal_all_neg = 1.0 / (1.0 + np.exp(-((v_all_neg_max - best_th_logit) / t_cal)))
    for th in [0.30, 0.40, 0.50, 0.60, 0.70]:
        print(
            f"  cal val th={th:.2f} -> pos={float((cal_probs[v_labels==1]>=th).mean())*100:5.1f}% "
            f"| negFP={float((cal_probs[v_labels==0]>=th).mean())*100:5.1f}% "
            f"| allNegFP={float((cal_all_neg>=th).mean())*100:5.1f}%"
        )

    # Export calibrated 2-input ONNX & QUInt8 quantize excluding ONLY the final out_proj Gemm node!
    student.eval().cpu()
    wrapper = CalibratedCEExportWrapper(student, best_th_logit, 1.0 / t_cal).eval()
    dummy = v3_tok(["What is the Redis timeout?"], ["Redis · socket timeout：1500ms"], return_tensors="pt")
    fp32_onnx = onnx_dir / "model.onnx"
    q8_onnx = onnx_dir / "model_quantized.onnx"

    torch.onnx.export(
        wrapper,
        (dummy["input_ids"], dummy["attention_mask"]),
        str(fp32_onnx),
        input_names=["input_ids", "attention_mask"],
        output_names=["logits"],
        dynamic_axes={
            "input_ids": {0: "batch_size", 1: "sequence_length"},
            "attention_mask": {0: "batch_size", 1: "sequence_length"},
            "logits": {0: "batch_size"},
        },
        opset_version=14,
        do_constant_folding=True,
        dynamo=False,
    )

    onnx_model = onnx.load(str(fp32_onnx))
    gemm_nodes = [n.name for n in onnx_model.graph.node if n.op_type in ("Gemm", "MatMul")]
    out_proj_nodes = [n for n in gemm_nodes if "out_proj" in n.lower()]
    exclude_nodes = [out_proj_nodes[-1]] if out_proj_nodes else ([gemm_nodes[-1]] if gemm_nodes else [])
    print(f"Quantizing ONNX (excluding final out_proj node only: {exclude_nodes})")

    quantize_dynamic(
        model_input=str(fp32_onnx),
        model_output=str(q8_onnx),
        weight_type=QuantType.QUInt8,
        nodes_to_exclude=exclude_nodes,
        extra_options={"MatMulConstBOnly": False},
    )

    v3_tok.save_pretrained(str(export_dir))
    cfg_dict = stu_cfg.to_dict()
    cfg_dict["model_type"] = "xlm-roberta"
    cfg_dict["architectures"] = ["XLMRobertaForSequenceClassification"]
    cfg_dict["num_labels"] = 1
    cfg_dict["dsh_memora_th_logit"] = round(best_th_logit, 5)
    cfg_dict["dsh_memora_calibration_temp"] = round(t_cal, 5)
    (export_dir / "config.json").write_text(json.dumps(cfg_dict, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")

    fp32_mb = fp32_onnx.stat().st_size / 1e6
    q8_mb = q8_onnx.stat().st_size / 1e6
    fp32_onnx.unlink()
    print(f"Exported ONNX: FP32={fp32_mb:.2f} MB -> QUInt8={q8_mb:.2f} MB ({q8_onnx})")

    # Parity & CPU Top-5 latency check
    sess = ort.InferenceSession(str(q8_onnx), providers=["CPUExecutionProvider"])
    test_qs = ["会话缓存淘汰策略配了什么？"] * 5
    test_ds = [
        "Redis · eviction policy：volatile-lru with 2GB cap",
        "Redis · cluster topology：3 primary shards and 3 replicas",
        "PostgreSQL · slow query threshold：300ms",
        "Nginx · upload body limit：25MB",
        "Kafka · order topic retention：7 days",
    ]
    enc = v3_tok(test_qs, test_ds, padding=True, truncation=True, max_length=192, return_tensors="pt")
    with torch.no_grad():
        pt_logits = wrapper(enc["input_ids"], enc["attention_mask"]).squeeze(-1).numpy()
    ort_inputs = {"input_ids": enc["input_ids"].numpy(), "attention_mask": enc["attention_mask"].numpy()}
    for _ in range(5):
        ort_logits = sess.run(["logits"], ort_inputs)[0].squeeze(-1)
    t0 = time.perf_counter()
    for _ in range(30):
        ort_logits = sess.run(["logits"], ort_inputs)[0].squeeze(-1)
    avg_ms = (time.perf_counter() - t0) * 1000 / 30

    pt_probs = 1.0 / (1.0 + np.exp(-pt_logits))
    ort_probs = 1.0 / (1.0 + np.exp(-ort_logits))
    max_prob_diff = float(np.max(np.abs(pt_probs - ort_probs)))
    print(f"Parity max |prob diff| = {max_prob_diff:.4f} | CPU Top-5 avg = {avg_ms:.2f} ms")
    for d, p, l in zip(test_ds, ort_probs, ort_logits):
        print(f"  prob={p:.4f} (logit={l:+.3f}) | {d}")


if __name__ == "__main__":
    main()
