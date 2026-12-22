import { expect, test, type Page } from "@playwright/test";
import { PDFDocument, rgb } from "pdf-lib";
import { cmd, openPdf, pageBox } from "./helpers";

test("print dialog: preview, 4 pages per sheet, odd pages, booklet", async ({ page }) => {
  await page.goto("/");
  await page.evaluate(() => localStorage.clear());
  await openPdf(page, "basic.pdf"); // 12 pages
  // Capture what would be printed instead of opening the system dialog.
  await page.evaluate(() => {
    window.print = () => {
      const imgs = [...document.querySelectorAll<HTMLImageElement>("#print-root img")];
      (window as unknown as { __printed: unknown }).__printed = {
        count: imgs.length,
        classes: imgs.map((i) => i.className),
        css: [...document.head.querySelectorAll("style")].map((s) => s.textContent).join("\n"),
      };
    };
  });
  await page.keyboard.press("Control+p");
  const dlg = page.locator(".print-dialog");
  await expect(dlg.locator(".print-frame canvas")).toBeVisible();
  await expect(dlg.locator(".print-count")).toHaveText("Sheet 1 of 12");
  await dlg.locator("select").nth(2).selectOption("4"); // Layout
  await expect(dlg.locator(".print-count")).toHaveText("Sheet 1 of 3");
  await dlg.locator("select").nth(1).selectOption("odd"); // 6 pages -> 2 sheets
  await expect(dlg.locator(".print-count")).toHaveText("Sheet 1 of 2");
  await dlg.getByRole("button", { name: "Next sheet" }).click();
  await expect(dlg.locator(".print-count")).toHaveText("Sheet 2 of 2");
  await dlg.getByRole("button", { name: "Print…" }).click();
  await expect.poll(() => page.evaluate(() => (window as unknown as { __printed?: { count: number } }).__printed?.count)).toBe(2);
  const printed = await page.evaluate(() => (window as unknown as { __printed: { classes: string[]; css: string } }).__printed);
  expect(printed.classes).toEqual(["sheet-p", "sheet-p"]);
  expect(printed.css).toContain("@page sheet-p { size: 210mm 297mm"); // A4
  // Remembered; a booklet of all 12 pages is 6 sides.
  await page.keyboard.press("Control+p");
  await expect(dlg.locator("select").nth(2)).toHaveValue("4");
  await dlg.locator("select").nth(1).selectOption("all");
  await dlg.locator("select").nth(2).selectOption("booklet");
  await expect(dlg.locator(".print-count")).toHaveText("Sheet 1 of 6");
  await page.keyboard.press("Escape");
  await expect(dlg).toHaveCount(0);
});

/** A bank-style form: red "Reset" for the screen only, blue button and green text field that do print. */
async function openBankForm(page: Page): Promise<void> {
  const doc = await PDFDocument.create();
  const p = doc.addPage([400, 300]);
  doc.addPage([400, 300]);
  const form = doc.getForm();
  const reset = form.createButton("Reset");
  reset.addToPage("Reset", p, { x: 300, y: 250, width: 80, height: 30, backgroundColor: rgb(1, 0, 0) });
  reset.acroField.getWidgets()[0].setFlags(0); // as in the BBL remittance form
  form.createButton("Logo").addToPage("Logo", p, { x: 200, y: 250, width: 80, height: 30, backgroundColor: rgb(0, 0, 1) });
  form.createTextField("name").addToPage(p, { x: 20, y: 150, width: 200, height: 30, backgroundColor: rgb(0, 1, 0) });
  await page.goto("/");
  await page.evaluate(() => localStorage.clear());
  const chooser = page.waitForEvent("filechooser");
  await cmd(page, '[data-action="open"]');
  await (await chooser).setFiles({ name: "bank.pdf", mimeType: "application/pdf", buffer: Buffer.from(await doc.save()) });
  await expect(page.locator("input.form-field")).toBeVisible();
  await page.locator("input.form-field").fill("THAI");
  await page.locator("input.form-field").press("Tab");
}

/** Print, and count the strongly red / green / blue pixels on the first sheet. */
async function printedColors(page: Page) {
  await page.evaluate(() => {
    window.print = () => {
      const img = document.querySelector<HTMLImageElement>("#print-root img")!;
      const c = document.createElement("canvas");
      [c.width, c.height] = [img.naturalWidth, img.naturalHeight];
      const ctx = c.getContext("2d")!;
      ctx.drawImage(img, 0, 0);
      const d = ctx.getImageData(0, 0, c.width, c.height).data;
      const n = { red: 0, green: 0, blue: 0 };
      for (let i = 0; i < d.length; i += 4) {
        const [r, g, b] = [d[i], d[i + 1], d[i + 2]];
        if (r > 200 && g < 60 && b < 60) n.red++;
        if (g > 200 && r < 60 && b < 60) n.green++;
        if (b > 200 && r < 60 && g < 60) n.blue++;
      }
      (window as unknown as { __colors: unknown }).__colors = n;
    };
  });
  await page.keyboard.press("Control+p");
  await page.locator(".print-dialog").getByRole("button", { name: "Print…" }).click();
  const get = () => page.evaluate(() => (window as unknown as { __colors?: { red: number; green: number; blue: number } }).__colors);
  await expect.poll(get).toBeTruthy();
  return (await get())!;
}

function expectOnlyResetMissing(n: { red: number; green: number; blue: number }): void {
  expect(n.red).toBe(0);
  expect(n.green).toBeGreaterThan(1000);
  expect(n.blue).toBeGreaterThan(1000);
}

test("a form's screen-only Reset button is not printed", async ({ page }) => {
  await openBankForm(page);
  expectOnlyResetMissing(await printedColors(page));
});

test("the Reset button is not printed after deleting a page of a filled form", async ({ page }) => {
  await openBankForm(page);
  await page.locator(".thumb").nth(1).click();
  await page.locator('.pageops [data-page-op="delete"]').click();
  await expect(page.locator(".thumb")).toHaveCount(1);
  expectOnlyResetMissing(await printedColors(page));
});

test("the Reset button is not printed on a redacted page", async ({ page }) => {
  await openBankForm(page);
  await page.locator('[data-mode="protect"]').click();
  await page.locator('.toolpanel [data-tool="redact"]').click();
  const b = await pageBox(page, 1);
  await page.mouse.move(b.x + b.width * 0.1, b.y + b.height * 0.75);
  await page.mouse.down();
  await page.mouse.move(b.x + b.width * 0.3, b.y + b.height * 0.9, { steps: 4 });
  await page.mouse.up();
  expectOnlyResetMissing(await printedColors(page));
});

test("Print clicked before the first preview is ready still prints", async ({ page }) => {
  await openBankForm(page);
  await page.evaluate(() => {
    window.print = () => ((window as unknown as { __printed: boolean }).__printed = true);
    // Click in the same instant the dialog appears, long before the preview.
    new MutationObserver((_m, o) => {
      const b = document.querySelector<HTMLButtonElement>(".print-dialog .btn.primary");
      if (!b) return;
      o.disconnect();
      b.click();
    }).observe(document.body, { childList: true });
  });
  await page.keyboard.press("Control+p");
  await expect.poll(() => page.evaluate(() => (window as unknown as { __printed?: boolean }).__printed)).toBe(true);
  await expect(page.locator(".print-dialog")).toHaveCount(0);
});
