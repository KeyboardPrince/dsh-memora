/**
 * A worker whose model is not there: the point of this fixture is that it says
 * so, in the protocol, instead of throwing. Every plugin test that is not about
 * the vector leg points at this one, so no unit test downloads or loads 23 MB.
 */
process.stdout.write(JSON.stringify({ type: 'unavailable', reason: 'no embedding model in tests' }) + '\n')
