import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.NEXCLIP_PLAYWRIGHT || "playwright");
const baseUrl = process.env.NEXCLIP_TEST_URL || "http://127.0.0.1:1420";
const output = new URL("../.zcode/annotation-regression/", import.meta.url);
await mkdir(output, { recursive: true });
const browser = await chromium.launch({ channel: "msedge", headless: true });
const results = [];

async function openEditor(deviceScaleFactor) {
  const page = await browser.newPage({ viewport: { width: 720, height: 520 }, deviceScaleFactor });
  await page.route("**/__annotation_fixture", (route) => route.fulfill({
    contentType: "text/html",
    body: '<html><body style="margin:0;background:white"><div id="editor"></div></body></html>',
  }));
  await page.goto(`${baseUrl}/__annotation_fixture`);
  await page.evaluate(async () => {
    const { AnnotationEditor } = await import("/src/components/annotation/editor.ts");
    const fixture = window.fixture = {};
    fixture.reset = (config = {}, saved) => {
      fixture.editor?.destroy();
      fixture.editor = new AnnotationEditor(document.querySelector("#editor"), document.createElement("canvas"), 700, 500, 1);
      fixture.editor.setConfig({ color: "#ff0000", lineStyle: "dotted", ...config });
      fixture.editor.setTool("line");
      if (saved) fixture.editor.restore(saved);
    };
    fixture.reset();
    fixture.pixels = async (scale = 1, live = false) => {
      const canvas = document.createElement("canvas");
      if (live) {
        const source = document.querySelector("#editor canvas:last-child");
        canvas.width = source.width;
        canvas.height = source.height;
        canvas.getContext("2d").drawImage(source, 0, 0);
      } else {
        const image = new Image();
        image.src = fixture.editor.toDataURL(scale);
        await image.decode();
        canvas.width = image.width;
        canvas.height = image.height;
        canvas.getContext("2d").drawImage(image, 0, 0);
      }
      return { width: canvas.width, height: canvas.height, data: canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height).data };
    };
    fixture.components = async (scale = 1) => {
      const { width, height, data } = await fixture.pixels(scale);
      const seen = new Uint8Array(width * height);
      const components = [];
      // Connected pixels reveal dot shape and spacing without inspecting Konva attributes.
      for (let index = 0; index < seen.length; index++) {
        if (seen[index] || data[index * 4 + 3] < 32) continue;
        const queue = [index];
        seen[index] = 1;
        let minX = width, minY = height, maxX = 0, maxY = 0, count = 0;
        for (let next = 0; next < queue.length; next++) {
          const pixel = queue[next], x = pixel % width, y = Math.floor(pixel / width);
          minX = Math.min(minX, x); maxX = Math.max(maxX, x);
          minY = Math.min(minY, y); maxY = Math.max(maxY, y);
          count++;
          for (const [dx, dy] of [[-1, 0], [1, 0], [0, -1], [0, 1]]) {
            const nx = x + dx, ny = y + dy, neighbor = ny * width + nx;
            if (nx < 0 || ny < 0 || nx >= width || ny >= height || seen[neighbor] || data[neighbor * 4 + 3] < 32) continue;
            seen[neighbor] = 1;
            queue.push(neighbor);
          }
        }
        components.push({ x: (minX + maxX) / 2, y: (minY + maxY) / 2, width: maxX - minX + 1, height: maxY - minY + 1, count });
      }
      return components;
    };
  });
  return page;
}

async function draw(page, start, end) {
  await page.mouse.move(...start);
  await page.mouse.down();
  await page.mouse.move(...end, { steps: 8 });
  await page.mouse.up();
}

try {
  for (const dpi of [1, 2]) {
    const page = await openEditor(dpi);
    const latest = () => page.evaluate(() => JSON.parse(fixture.editor.serialize()).nodes.at(-1));
    await page.evaluate(() => {
      fixture.reset({ rectRadius: 12, shapeLines: { rect: "dashed", arrow: "dotted" }, arrowDirection: "both" });
      fixture.editor.setTool("rect");
    });
    await draw(page, [100, 100], [370, 260]);
    const rect = await latest();
    assert.equal(rect.attrs.cornerRadius, 12);
    assert.ok(rect.attrs.dash.length);
    await page.evaluate(() => fixture.editor.setTool("select"));
    await page.mouse.click(101, 160);
    const handle = await page.evaluate(() => {
      const tr = fixture.editor.transformer;
      return tr.nodes().length && tr.rotateEnabled() && tr.findOne(".rotater").getAbsolutePosition();
    });
    assert.ok(handle, "selected rectangle has a rotation handle");
    await draw(page, [handle.x, handle.y], [410, 175]);
    assert.ok(Math.abs((await latest()).attrs.rotation) > 10, "dragging the handle rotates the shape");
    await page.evaluate(() => fixture.editor.setTool("arrow"));
    await draw(page, [90, 320], [410, 350]);
    const arrow = await latest();
    assert.equal(arrow.children.length, 3);
    assert.ok(arrow.children[0].attrs.dash.length);
    await page.evaluate(() => {
      fixture.editor.setConfig({ textBackground: "#00000099", outlineWidth: 3, outlineColor: "#00ff00" });
      fixture.editor.setTool("text");
    });
    await draw(page, [150, 390], [430, 460]);
    await page.locator("[data-annotation-input]").waitFor();
    await page.keyboard.type("NexClip");
    await page.keyboard.press("Enter");
    const text = await latest();
    assert.equal(text.attrs.text, "NexClip");
    assert.equal(text.attrs.__background, "#00000099");
    assert.equal(text.attrs.stroke, "#00ff00");
    assert.equal(text.attrs.strokeWidth, 3);
    const original = await page.evaluate(() => fixture.editor.toDataURL());
    await page.evaluate(() => fixture.reset({}, fixture.editor.serialize()));
    assert.ok(await page.evaluate(src => fixture.editor.toDataURL() === src, original), "restored shape pixels");
    await page.evaluate(() => {
      fixture.editor.setConfig({ blurShape: "circle" });
      fixture.editor.setTool("blur");
    });
    await draw(page, [160, 200], [240, 250]);
    assert.equal((await latest()).className, "Ellipse");
    results.push(`${dpi}x display: rounded rectangle, rotation, two-headed arrow, styled text and elliptical mosaic`);
    for (const width of [1, 4, 20]) {
      for (const [name, end] of [["horizontal", [620, 60]], ["vertical", [60, 440]], ["diagonal", [620, 440]]]) {
        await page.evaluate((strokeWidth) => fixture.reset({ strokeWidth }), width);
        await draw(page, [60, 60], end);
        for (const scale of [1, 2]) {
          const dots = await page.evaluate((value) => fixture.components(value), scale);
          assert.ok(dots.length > 5, `${name}, width ${width}, scale ${scale}: visible dots`);
          for (const dot of dots) {
            assert.ok(Math.abs(dot.width - dot.height) <= 1, `${name}, width ${width}: round dot, got ${dot.width}x${dot.height}`);
            assert.ok(Math.abs(dot.width - width * scale) <= 2, `${name}: dot diameter follows width`);
          }
          const ordered = dots.sort((a, b) => Math.hypot(a.x - 60 * scale, a.y - 60 * scale) - Math.hypot(b.x - 60 * scale, b.y - 60 * scale));
          for (let i = 1; i < ordered.length; i++) {
            const distance = Math.hypot(ordered[i].x - ordered[i - 1].x, ordered[i].y - ordered[i - 1].y);
            assert.ok(Math.abs(distance - width * 2.2 * scale) < 1.5, `${name}: even dot spacing`);
          }
        }
      }
    }
    results.push(`${dpi}x display: round dots and spacing at widths 1/4/20, three directions, 1x/2x export`);

    await page.evaluate(() => fixture.reset({ strokeWidth: 12 }));
    await page.mouse.click(80, 80);
    let dots = await page.evaluate(() => fixture.components());
    assert.equal(dots.length, 1, "single click creates one dot");
    assert.equal(dots[0].width, 12);
    await page.evaluate(() => fixture.editor.undo());
    assert.equal((await page.evaluate(() => fixture.components())).length, 0, "undo removes dot");
    await page.evaluate(() => fixture.editor.redo());
    assert.deepEqual(await page.evaluate(() => fixture.components()), dots, "redo restores dot");

    await page.evaluate(() => fixture.reset({ strokeWidth: 8 }));
    await draw(page, [80, 100], [400, 200]);
    await page.mouse.move(80, 100);
    await page.mouse.down();
    await page.mouse.move(400, 300);
    await page.mouse.move(80, 100);
    await page.mouse.up();
    dots = await page.evaluate(() => fixture.components());
    assert.ok(dots.every((dot) => dot.y < 205), "returning to the origin leaves no old preview");

    await page.evaluate(() => fixture.reset({ strokeWidth: 8 }));
    await page.mouse.move(80, 100);
    await page.mouse.down();
    await page.mouse.move(500, 100);
    const preview = await page.evaluate(async () => {
      await new Promise(requestAnimationFrame);
      await new Promise(requestAnimationFrame);
      const previous = await fixture.pixels(1, true);
      // Two moves in one frame reproduce stale pixels caused by drawing a node directly.
      const content = document.querySelector(".konvajs-content");
      for (const [clientX, clientY] of [[500, 320], [300, 220]]) {
        content.dispatchEvent(new MouseEvent("mousemove", { clientX, clientY, buttons: 1, bubbles: true }));
      }
      const before = await fixture.pixels(1, true);
      const expected = await fixture.pixels(window.devicePixelRatio);
      let extraPixels = 0;
      for (let i = 3; i < before.data.length; i += 4) {
        if (before.data[i] > 32 && expected.data[i] === 0 && previous.data[i] === 0) extraPixels++;
      }
      return extraPixels;
    });
    // A scheduled whole-layer draw may still show the previous frame, but not both interim lines.
    assert.equal(preview, 0, "preview does not paint multiple obsolete lines in the same frame");
    await page.mouse.up();
    await page.evaluate(async () => {
      await new Promise(requestAnimationFrame);
      await new Promise(requestAnimationFrame);
    });
    assert.equal(await page.evaluate(async () => {
      const live = await fixture.pixels(1, true);
      const exported = await fixture.pixels(window.devicePixelRatio);
      return live.data.every((value, i) => value === exported.data[i]);
    }), true, "settled preview matches exported pixels");
    results.push(`${dpi}x display: single dot, undo/redo, drag reversal and clean preview`);

    await page.evaluate(() => fixture.reset({ strokeWidth: 10, lineShape: "wavy" }));
    await draw(page, [60, 200], [620, 200]);
    dots = await page.evaluate(() => fixture.components());
    assert.ok(dots.length > 20);
    assert.ok(Math.max(...dots.map((dot) => dot.y)) - Math.min(...dots.map((dot) => dot.y)) > 10, "dots follow wave");
    assert.ok(dots.every((dot) => Math.abs(dot.width - dot.height) <= 1), "wave dots stay round");
    const saved = await page.evaluate(() => fixture.editor.serialize());
    const png = await page.evaluate(() => fixture.editor.toDataURL(2));
    await page.evaluate((json) => fixture.reset({}, json), saved);
    assert.equal(await page.evaluate(() => fixture.editor.toDataURL(2)), png, "save/restore preserves rendering");
    const legacy = JSON.parse(saved);
    legacy.nodes[0].attrs.dash[0] = 0.1;
    delete legacy.nodes[0].attrs.lineCap;
    await page.evaluate((json) => fixture.reset({}, json), JSON.stringify(legacy));
    assert.equal(await page.evaluate(() => fixture.editor.toDataURL(2)), png, "legacy dotted line restores as round dots");
    legacy.nodes[0].attrs.points = [80, 80, 80, 80];
    await page.evaluate((json) => fixture.reset({}, json), JSON.stringify(legacy));
    assert.equal((await page.evaluate(() => fixture.components())).length, 1, "legacy click restores a visible dot");
    results.push(`${dpi}x display: wavy dots, lossless save/restore and legacy annotations`);

    await page.evaluate(() => fixture.reset({ strokeWidth: 10 }));
    await draw(page, [60, 80], [620, 80]);
    await page.evaluate(() => fixture.editor.setTool("select"));
    await page.mouse.click(60, 80);
    assert.equal(await page.evaluate(() => fixture.editor.hasSelection()), true);
    await page.evaluate(() => {
      fixture.editor.setConfig({ lineStyle: "solid" });
      fixture.editor.setTool("line");
    });
    assert.equal((await page.evaluate(() => fixture.components())).length, 1, "switching to solid removes gaps");
    for (const [style, count] of [["dashed", 11], ["dotted", 26]]) {
      await page.evaluate(() => fixture.editor.setTool("select"));
      await page.mouse.click(65, 80);
      await page.evaluate((lineStyle) => {
        fixture.editor.setConfig({ lineStyle });
        fixture.editor.setTool("line");
      }, style);
      const marks = await page.evaluate(() => fixture.components());
      assert.equal(marks.length, count, `switching to ${style} updates spacing`);
      assert.ok(marks.every((mark) => style === "dotted" ? Math.abs(mark.width - mark.height) <= 1 : mark.width > mark.height), `${style} has correct caps`);
    }
    await page.evaluate(() => fixture.editor.setTool("select"));
    await page.mouse.click(60, 80);
    await page.evaluate(() => {
      fixture.editor.setConfig({ strokeWidth: 20 });
      fixture.editor.setTool("line");
    });
    assert.ok((await page.evaluate(() => fixture.components())).every((dot) => dot.width === 20 && dot.height === 20), "restyling updates dot diameter");
    results.push(`${dpi}x display: selected line switches between all styles and changes width`);

    await page.evaluate(() => {
      fixture.reset({ strokeWidth: 10 });
      fixture.editor.setTool("draw");
    });
    await draw(page, [60, 100], [620, 100]);
    await page.evaluate(() => fixture.editor.setTool("select"));
    await page.mouse.click(80, 100);
    await page.evaluate(() => {
      fixture.editor.setConfig({ color: "#0099ff" });
      fixture.editor.setTool("draw");
    });
    assert.equal((await page.evaluate(() => fixture.components())).length, 1, "dotted line style does not leak to freehand drawings");

    await page.evaluate(() => fixture.reset({ strokeWidth: 10 }));
    await page.mouse.move(60, 80);
    await page.mouse.down();
    await page.mouse.move(200, 80);
    await page.evaluate(() => document.querySelector(".konvajs-content").dispatchEvent(new MouseEvent("mouseup", {
      clientX: 600, clientY: 80, bubbles: true,
    })));
    await page.mouse.up();
    assert.ok(Math.max(...(await page.evaluate(() => fixture.components())).map((dot) => dot.x)) > 580, "release position updates final endpoint");
    results.push(`${dpi}x display: freehand style isolation and final release position`);

    await page.evaluate(() => fixture.reset({ lineStyle: "solid", strokeWidth: 4 }));
    await draw(page, [60, 200], [620, 200]);
    await page.evaluate(() => fixture.editor.setTool("eraser"));
    await draw(page, [300, 150], [300, 250]);
    assert.equal((await page.evaluate(() => fixture.components())).length, 2, "pixel eraser cuts the line");
    await page.evaluate(() => fixture.reset({}, fixture.editor.serialize()));
    assert.equal((await page.evaluate(() => fixture.components(2))).length, 2, "the cut survives reopening and export");
    await page.evaluate(() => fixture.editor.setTool("select"));
    await page.mouse.click(100, 200);
    assert.ok(await page.evaluate(() => fixture.editor.hasSelection()), "remaining stroke stays selectable");
    await page.evaluate(() => {
      fixture.editor.setTool("eraser");
      fixture.editor.setConfig({ eraserMode: "stroke" });
    });
    await page.mouse.click(500, 200);
    assert.equal(await page.evaluate(() => fixture.editor.hasShapes()), false, "a leftover mask is not a visible annotation");
    await page.evaluate(() => fixture.editor.undo());
    assert.equal((await page.evaluate(() => fixture.components())).length, 2, "undo restores the cut line");
    results.push(`${dpi}x display: pixel erasure, restore, selection, whole stroke erasure and undo`);

    await page.evaluate(() => fixture.reset());
    for (const [index, width] of [1, 4, 10, 20].entries()) {
      await page.evaluate((strokeWidth) => fixture.editor.setConfig({ strokeWidth }), width);
      await draw(page, [60, 60 + index * 65], [620, 60 + index * 65]);
    }
    await page.evaluate(() => fixture.editor.setConfig({ strokeWidth: 10, lineShape: "wavy" }));
    await draw(page, [60, 365], [620, 365]);
    await page.mouse.move(710, 510);
    await page.screenshot({ path: fileURLToPath(new URL(`dotted-lines-${dpi}x.png`, output)) });
    await page.close();
  }
  console.log(results.map((result) => `PASS ${result}`).join("\n"));
} finally {
  await browser.close();
}
