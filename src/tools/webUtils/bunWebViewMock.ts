export const BUN_WEBVIEW_MOCK = `/**
 * Bun.WebView mock interface and definitions.
 * Provides types and fallbacks for environments where Bun.WebView is not native.
 */

export interface WebViewOptions {
  url?: string;
  html?: string;
  width?: number;
  height?: number;
  title?: string;
  frameless?: boolean;
  macOSWindowTransparency?: boolean;
}

export class WebView {
  constructor(options?: WebViewOptions) {
    if (typeof Bun === "undefined" || !("WebView" in Bun)) {
      console.warn("[Bun.WebView] Native WebView not available in this environment. Running in mock mode.");
    }
  }

  public run(): Promise<void> {
    return Promise.resolve();
  }

  public reload(): void {}

  public close(): void {}

  public evaluateJavaScript(code: string): Promise<any> {
    return Promise.resolve(null);
  }
}
`;