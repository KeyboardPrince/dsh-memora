/**
 * A worker that dies before it can say anything: the model package crashed, or
 * the interpreter could not load the file at all. The host has to turn that into
 * a reason rather than a rejection on the path that assembles a prompt.
 */
process.exit(3)
