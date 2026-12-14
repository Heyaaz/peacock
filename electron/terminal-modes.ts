
type Parse = "ground" | "escape" | "csi" | "private" | "bang";

type AltScreenMode = 47 | 1047 | 1049;
type MouseProtocolMode = 1000 | 1002 | 1003;
type MouseEncodingMode = 1005 | 1006 | 1015;

export class TerminalModeTracker {
  private cursorVisible = true;
  private applicationCursor = false;
  private bracketedPaste = false;
  private focusReporting = false;
  private altScreen: AltScreenMode | null = null;
  private mouseProtocol: MouseProtocolMode | null = null;
  private mouseEncoding: MouseEncodingMode | null = null;
  private parse: Parse = "ground";
  private params = "";

  feed(text: string): void {
    let at = this.parse === "ground" ? text.indexOf("\x1b") : 0;
    while (at !== -1 && at < text.length) {
      const char = text[at]!;
      if (char === "\x1b") {
        this.parse = "escape";
      } else {
        switch (this.parse) {
          case "ground":
            break;
          case "escape":
            if (char === "c") this.reset();
            this.parse = char === "[" ? "csi" : "ground";
            break;
          case "csi":
            this.params = "";
            this.parse = char === "?" ? "private" : char === "!" ? "bang" : "ground";
            break;
          case "bang":
            if (char === "p") {
              this.cursorVisible = true;
              this.applicationCursor = false;
            }
            this.parse = "ground";
            break;
          case "private":
            if (/[\d;:]/u.test(char)) {
              if (this.params.length < 256) this.params += char;
              break;
            }
            if (char === "h" || char === "l") this.apply(this.params, char === "h");
            this.parse = "ground";
            break;
        }
      }
      at = this.parse === "ground" ? text.indexOf("\x1b", at + 1) : at + 1;
    }
  }

  clone(): TerminalModeTracker {
    const copy = new TerminalModeTracker();
    Object.assign(copy, this);
    return copy;
  }

  restore(): string {
    let sequences = "";
    const set = (mode: number, on = true): void => {
      sequences += `\x1b[?${mode}${on ? "h" : "l"}`;
    };
    if (this.altScreen !== null) set(this.altScreen);
    if (!this.cursorVisible) set(25, false);
    if (this.applicationCursor) set(1);
    if (this.bracketedPaste) set(2004);
    if (this.focusReporting) set(1004);
    if (this.mouseProtocol !== null) set(this.mouseProtocol);
    if (this.mouseEncoding !== null) set(this.mouseEncoding);
    return sequences;
  }

  private reset(): void {
    this.cursorVisible = true;
    this.applicationCursor = false;
    this.bracketedPaste = false;
    this.focusReporting = false;
    this.altScreen = null;
    this.mouseProtocol = null;
    this.mouseEncoding = null;
  }

  private apply(params: string, on: boolean): void {
    for (const param of params.split(";")) {
      const mode = param.split(":")[0]!;
      if (/^\d+$/u.test(mode)) this.set(Number(mode), on);
    }
  }

  private set(mode: number, on: boolean): void {
    switch (mode) {
      case 1:
        this.applicationCursor = on;
        break;
      case 25:
        this.cursorVisible = on;
        break;
      case 47:
      case 1047:
      case 1049:
        this.altScreen = on ? mode : null;
        break;
      case 1000:
      case 1002:
      case 1003:
        if (on) this.mouseProtocol = mode;
        else if (this.mouseProtocol === mode) this.mouseProtocol = null;
        break;
      case 1005:
      case 1006:
      case 1015:
        if (on) this.mouseEncoding = mode;
        else if (this.mouseEncoding === mode) this.mouseEncoding = null;
        break;
      case 1004:
        this.focusReporting = on;
        break;
      case 2004:
        this.bracketedPaste = on;
        break;
    }
  }
}
