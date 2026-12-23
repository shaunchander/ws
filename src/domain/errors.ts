// The two ways a command fails on purpose.
import { Data } from "effect";

// A failure the caller can act on: printed as `ws: <message>`, exit 1. Anything else is a bug and crashes.
export class WsError extends Data.TaggedError("WsError")<{ readonly message: string }> {}
// The command line could not be parsed.
export class UsageError extends Data.TaggedError("UsageError")<{ readonly message: string }> {}
