// SPDX-License-Identifier: AGPL-3.0-or-later
// Interlinear — let a translation block follow the typography of its source
// paragraph (size, line height, indent, alignment and margins).
//
// Reading Mode normalises the PDF into a linear flow, so the original columns
// and page geometry are gone, but the paragraph-level typography survives in
// the source element. Copying it makes a translated page read like the paper
// instead of like a uniform block of plugin-styled text.
//
// All measurements are converted to relative units so Zotero's own font zoom
// keeps source and translation in step.

export interface SourceTypography {
  /** Font size relative to the document root, e.g. `1.25em`. */
  fontSize: string;
  /** Unitless line height, e.g. `1.45`. */
  lineHeight: string;
  /** First-line indent relative to the source font size. */
  textIndent: string;
  marginTop: string;
  marginBottom: string;
  textAlign: string;
  fontWeight: string;
  fontStyle: string;
}

const APPLIED_PROPERTIES = [
  "font-size",
  "line-height",
  "text-indent",
  "margin-top",
  "margin-bottom",
  "text-align",
  "font-weight",
  "font-style",
] as const;

function pixels(value: string | null | undefined): number {
  const parsed = Number.parseFloat(String(value ?? ""));
  return Number.isFinite(parsed) ? parsed : 0;
}

function ratio(value: number, unit: number, digits = 3): string {
  if (!(value > 0) || !(unit > 0)) return "";
  return `${Number((value / unit).toFixed(digits))}`;
}

/**
 * Read the paragraph-level typography of a source element. Returns null when
 * the window cannot compute styles (a torn-down iframe).
 */
export function readSourceTypography(source: HTMLElement | null): SourceTypography | null {
  if (!source) return null;
  const doc = source.ownerDocument;
  const win: any = doc?.defaultView;
  if (!doc || !win?.getComputedStyle) return null;
  let style: CSSStyleDeclaration;
  let rootStyle: CSSStyleDeclaration;
  try {
    style = win.getComputedStyle(source);
    rootStyle = win.getComputedStyle(doc.documentElement);
  } catch (_) {
    return null;
  }
  if (!style) return null;

  const rootFont = pixels(rootStyle?.fontSize) || 16;
  const font = pixels(style.fontSize);
  const line = pixels(style.lineHeight);
  const indent = pixels(style.textIndent);
  const marginTop = pixels(style.marginTop);
  const marginBottom = pixels(style.marginBottom);

  return {
    fontSize: font > 0 ? `${ratio(font, rootFont)}em` : "",
    lineHeight: line > 0 && font > 0 ? ratio(line, font, 2) : "",
    textIndent: font > 0 && indent !== 0 ? `${ratio(indent, font, 2)}em` : "",
    marginTop: font > 0 && marginTop > 0 ? `${ratio(marginTop, font, 2)}em` : "",
    marginBottom: font > 0 && marginBottom > 0 ? `${ratio(marginBottom, font, 2)}em` : "",
    textAlign: String(style.textAlign || ""),
    fontWeight: String(style.fontWeight || ""),
    fontStyle: String(style.fontStyle || ""),
  };
}

/** Remove every inline typography property so the stylesheet applies again. */
export function clearSourceTypography(block: HTMLElement): void {
  for (const property of APPLIED_PROPERTIES) {
    try {
      block.style.removeProperty(property);
    } catch (_) {
      // A detached element has no style declaration to clean.
    }
  }
}

/** Copy the paragraph metrics onto the translation block as inline styles. */
export function applySourceTypography(
  block: HTMLElement | null,
  typography: SourceTypography | null,
): void {
  if (!block?.style) return;
  clearSourceTypography(block);
  if (!typography) return;
  const set = (property: string, value: string) => {
    if (!value) return;
    try {
      block.style.setProperty(property, value);
    } catch (_) {
      // Ignore a value the engine rejects; the rest still applies.
    }
  };
  set("font-size", typography.fontSize);
  set("line-height", typography.lineHeight);
  set("text-indent", typography.textIndent);
  set("margin-top", typography.marginTop);
  set("margin-bottom", typography.marginBottom);
  set("text-align", typography.textAlign);
  set("font-weight", typography.fontWeight);
  set("font-style", typography.fontStyle);
}
