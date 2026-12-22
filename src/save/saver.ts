import { AnnotationMode } from "pdfjs-dist";
import type { DocumentStore } from "../core/documents";
import type { Annotation, EditState, FormValue, PageRef, StoredImage } from "../edit/model";
import { isStandardFont, textFontCss, textLines } from "../edit/model";
import { fontFileBytes } from "../ui/systemFonts";
import type { PlanPage, SavePlan } from "./applyEdits";
import type { Protection } from "./encrypt";
import SaveWorker from "./save.worker?worker";

/** Characters outside printable ASCII + Latin-1 can't use the built-in font. */
const NEEDS_RASTER_TEXT = /[^\n -~ -ÿ]/;
const RASTER_MAX_PIXELS = 12 * 1024 * 1024;

export interface SaveOptions {
  pages?: readonly PageRef[]; // subset (extract); default = all
  onProgress?: (label: string, fraction: number) => void;
  /** Protect the saved file with a password. */
  protect?: Protection;
}

/**
 * Main-thread half of saving: gathers bytes, pre-renders the few things that
 * need a browser (true redaction rasters, non-Latin text), then hands
 * everything to the worker - transferring buffers, not copying them.
 */
export async function buildPdf(
  state: EditState,
  store: DocumentStore,
  images: Map<string, StoredImage>,
  opts: SaveOptions = {},
): Promise<Uint8Array> {
  try {
    return await build(state, store, images, opts, false);
  } catch (e) {
    // An encryption the saver can't undo: fall back to saving those pages as images.
    if ((e as Error)?.name !== "UnsupportedEncryptionError") throw e;
    return build(state, store, images, opts, true);
  }
}

async function build(
  state: EditState,
  store: DocumentStore,
  images: Map<string, StoredImage>,
  opts: SaveOptions,
  rasterEncrypted: boolean,
): Promise<Uint8Array> {
  const progress = opts.onProgress ?? (() => {});
  const pages = opts.pages ?? state.pages;
  const byPage = new Map<string, Annotation[]>();
  for (const a of state.annotations) {
    const list = byPage.get(a.pageId);
    if (list) list.push(a);
    else byPage.set(a.pageId, [a]);
  }

  const planPages: PlanPage[] = [];
  const needBytes = new Set<string>();
  const textImages: Record<string, Uint8Array> = {};
  const fontFiles: Record<string, Uint8Array | null> = {};
  const usedImages = new Set<string>();
  let rastered = 0;
  const rasterTotal = pages.filter((p) => mustRaster(p, byPage, store, rasterEncrypted)).length;

  for (const ref of pages) {
    const annotations = byPage.get(ref.id) ?? [];
    const pp: PlanPage = {
      docId: ref.docId,
      srcIndex: ref.srcIndex,
      rotation: ref.rotation,
      blank: ref.blank,
      crop: ref.crop,
      annotations,
    };
    if (mustRaster(ref, byPage, store, rasterEncrypted)) {
      progress("Applying redactions", rastered / Math.max(1, rasterTotal));
      pp.raster = await rasterizePage(ref, store, annotations.filter((a) => a.type === "redact"));
      rastered++;
    } else if (ref.docId) {
      needBytes.add(ref.docId);
    }
    for (const a of annotations) {
      if (a.type === "image") usedImages.add(a.imageId);
      // Thai / CJK need system shaping; installed fonts get a picture too, used
      // if their file can't be embedded.
      if (a.type === "text" && (NEEDS_RASTER_TEXT.test(a.text) || !isStandardFont(a.font))) textImages[a.id] = await renderTextPng(a);
      if (a.type === "text" && !isStandardFont(a.font) && !(a.font! in fontFiles)) fontFiles[a.font!] = await fontFileBytes(a.font!);
    }
    planPages.push(pp);
  }

  progress("Reading file", 0);
  const sources: Record<string, Uint8Array> = {};
  const transfer: ArrayBuffer[] = [];
  for (const id of needBytes) {
    const doc = store.docs.get(id)!;
    const bytes = await doc.source.readAll();
    sources[id] = doc.source.freshReadAll ? bytes : bytes.slice();
    transfer.push(sources[id].buffer as ArrayBuffer);
  }

  const formValues: Record<string, Record<string, FormValue>> = {};
  for (const [key, v] of Object.entries(state.formValues)) {
    const i = key.indexOf("|");
    (formValues[key.slice(0, i)] ??= {})[key.slice(i + 1)] = v;
  }

  const imgs: SavePlan["images"] = {};
  for (const id of usedImages) {
    const im = images.get(id);
    if (im) imgs[id] = { bytes: im.bytes.slice(), mime: im.mime };
  }

  const plan: SavePlan = { sources, pages: planPages, formValues, images: imgs, textImages, sourceNames: Object.fromEntries([...needBytes].map((id) => [id, store.docs.get(id)!.source.name.replace(/[.]pdf$/i, "")])), fontFiles: Object.fromEntries(Object.entries(fontFiles).filter((e): e is [string, Uint8Array] => !!e[1])), nativeAnnotations: localStorage.getItem("pdfstudio:nativeAnnotations") === "1", incremental: localStorage.getItem("pdfstudio:incremental") === "1", protect: opts.protect, pageLabels: opts.pages ? undefined : state.pageLabels?.slice(), passwords: Object.fromEntries([...needBytes].flatMap((id) => { const pw = store.docs.get(id)!.password; return pw ? [[id, pw]] : []; })) };
  progress("Writing PDF", 0);
  return runWorker(plan, transfer, (f) => progress("Writing PDF", f));
}

function mustRaster(ref: PageRef, byPage: Map<string, Annotation[]>, store: DocumentStore, rasterEncrypted: boolean): boolean {
  if (!ref.docId) return false;
  if (rasterEncrypted && store.docs.get(ref.docId)?.encrypted) return true;
  return (byPage.get(ref.id) ?? []).some((a) => a.type === "redact");
}

function runWorker(plan: SavePlan, transfer: ArrayBuffer[], onProgress: (f: number) => void): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const w = new SaveWorker();
    w.onmessage = (e: MessageEvent) => {
      const m = e.data;
      if (m.type === "progress") onProgress(m.done / Math.max(1, m.total));
      else if (m.type === "done") {
        w.terminate();
        resolve(m.bytes as Uint8Array);
      } else if (m.type === "error") {
        w.terminate();
        const err = new Error(m.message);
        err.name = m.name;
        reject(err);
      }
    };
    w.onerror = (e) => {
      w.terminate();
      reject(new Error(e.message || "Save worker crashed"));
    };
    w.postMessage(plan, transfer);
  });
}

/**
 * True redaction: the page is re-rendered to an image with the boxes burned
 * in, and the original page (text, vectors, hidden layers) is discarded.
 * A black rectangle drawn over text - what many tools call "redaction" -
 * leaves the text selectable underneath.
 */
async function rasterizePage(
  ref: PageRef,
  store: DocumentStore,
  redactions: Annotation[],
): Promise<PlanPage["raster"]> {
  const page = (await store.getPage(ref))!;
  const base = page.getViewport({ scale: 1, rotation: 0 });
  let scale = 200 / 72;
  if (base.width * base.height * scale * scale > RASTER_MAX_PIXELS) {
    scale = Math.sqrt(RASTER_MAX_PIXELS / (base.width * base.height));
  }
  const vp = page.getViewport({ scale, rotation: 0 });
  const canvas = document.createElement("canvas");
  canvas.width = Math.ceil(vp.width);
  canvas.height = Math.ceil(vp.height);
  const ctx = canvas.getContext("2d", { alpha: false })!;
  // The picture replaces the page, so buttons not meant for paper (a form's
  // "Reset") are left out; everything else looks as it does on screen.
  const storage = store.docs.get(ref.docId!)!.pdf.annotationStorage;
  const buttons = (await page.getAnnotations()).filter((a) => a.pushButton && !(a.annotationFlags & 4)); // 4 = Print
  for (const b of buttons) storage.setValue(b.id, { noView: true });
  const annotationMode = buttons.length ? AnnotationMode.ENABLE_STORAGE : AnnotationMode.ENABLE;
  await page.render({ canvas, canvasContext: ctx, viewport: vp, background: "white", annotationMode } as Parameters<
    typeof page.render
  >[0]).promise;
  ctx.setTransform(...(vp.transform as [number, number, number, number, number, number]));
  ctx.fillStyle = "#000";
  for (const a of redactions) {
    if (!("box" in a)) continue;
    ctx.save();
    ctx.translate(a.box.x, a.box.y);
    ctx.rotate((a.box.rot * Math.PI) / 180);
    ctx.fillRect(0, 0, a.box.w, a.box.h);
    ctx.restore();
  }
  const blob = await new Promise<Blob>((r) => canvas.toBlob((b) => r(b!), "image/jpeg", 0.9));
  canvas.width = canvas.height = 0;
  page.cleanup();
  return {
    bytes: new Uint8Array(await blob.arrayBuffer()),
    view: page.view.slice(),
    rotate: page.rotate,
  };
}

/** Render a text box with system fonts (full Unicode + complex scripts like Thai). */
async function renderTextPng(a: Extract<Annotation, { type: "text" }>): Promise<Uint8Array> {
  const k = 4; // 4 px per point = 288 dpi
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.ceil(a.box.w * k));
  canvas.height = Math.max(1, Math.ceil(a.box.h * k));
  const ctx = canvas.getContext("2d")!;
  ctx.scale(k, k);
  ctx.fillStyle = a.color;
  ctx.font = `${a.fontSize}px ${textFontCss(a)}`;
  ctx.textBaseline = "alphabetic";
  for (const l of textLines(a)) ctx.fillText(l.text, 2, l.baseline + 2);
  const blob = await new Promise<Blob>((r) => canvas.toBlob((b) => r(b!), "image/png"));
  canvas.width = canvas.height = 0;
  return new Uint8Array(await blob.arrayBuffer());
}

