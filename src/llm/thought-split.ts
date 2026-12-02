/**
 * Gemini's OpenAI-compatible endpoint, asked for its thoughts
 * (`thinking_config.include_thoughts`), streams them inside `content`:
 * `<thought>…</thought>` ahead of the answer. This splits a stream of content
 * pieces back into the two, holding back a tag cut across pieces.
 *
 * Only thoughts that lead the content count: once the answer has started,
 * everything is answer, so a reply that quotes the tag stays whole.
 */
const OPEN = "<thought>";
const CLOSE = "</thought>";

export interface SplitPiece {
  thought: string;
  text: string;
}

/** Length of the longest tail of `s` that begins `tag`. */
function partialTagTail(s: string, tag: string): number {
  for (let n = Math.min(s.length, tag.length - 1); n > 0; n--) if (tag.startsWith(s.slice(-n))) return n;
  return 0;
}

export class ThoughtSplitter {
  private mode: "lead" | "thought" | "text" = "lead";
  private held = "";
  private sawThought = false;

  push(piece: string): SplitPiece {
    const out: SplitPiece = { thought: "", text: "" };
    let buf = this.held + piece;
    this.held = "";
    for (;;) {
      if (this.mode === "text") {
        out.text += buf;
        return out;
      }
      if (this.mode === "thought") {
        const end = buf.indexOf(CLOSE);
        if (end < 0) {
          const keep = partialTagTail(buf, CLOSE);
          out.thought += buf.slice(0, buf.length - keep);
          this.held = buf.slice(buf.length - keep);
          return out;
        }
        out.thought += buf.slice(0, end);
        buf = buf.slice(end + CLOSE.length);
        this.mode = "lead";
        continue;
      }
      // Leading: whitespace, a (possibly partial) opening tag, or the answer.
      const trimmed = buf.trimStart();
      if (trimmed === "" || (trimmed.length < OPEN.length && OPEN.startsWith(trimmed))) {
        this.held = buf;
        return out;
      }
      if (trimmed.startsWith(OPEN)) {
        buf = trimmed.slice(OPEN.length);
        this.mode = "thought";
        this.sawThought = true;
        continue;
      }
      this.mode = "text";
      // The blank line Gemini leaves after a thought is not part of the answer.
      if (this.sawThought) buf = trimmed;
    }
  }

  /** What is still held back once the stream ends. */
  flush(): SplitPiece {
    const held = this.held;
    this.held = "";
    if (this.mode === "thought") return { thought: held, text: "" };
    return { thought: "", text: this.sawThought ? held.trimStart() : held };
  }
}
