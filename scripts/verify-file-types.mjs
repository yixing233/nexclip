import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const scriptDirectory = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(scriptDirectory, "..");
const entryPoint = path.join(projectRoot, "src", "utils", "fileType.ts");

const buildResult = await build({
  entryPoints: [entryPoint],
  bundle: true,
  format: "esm",
  platform: "node",
  write: false,
  logLevel: "silent",
});

const output = buildResult.outputFiles[0];
assert.ok(output, "esbuild did not produce a JavaScript bundle");

const moduleUrl = `data:text/javascript;base64,${Buffer.from(output.text).toString("base64")}`;
const { getFileIconType } = await import(moduleUrl);
assert.equal(typeof getFileIconType, "function", "getFileIconType must be exported");

const cases = [
  ["draw.canvas", "canvas"],
  ["board.drawio", "canvas"],
  ["sketch.excalidraw", "canvas"],
  ["README.md", "markdown"],
  ["page.mdx", "markdown"],
  ["data.json", "json"],
  ["config.jsonc", "json"],
  ["notebook.ipynb", "json"],
  ["diagram.svg", "svg"],
  ["bundle.zip", "archive"],
  ["schema.sql", "database"],
  ["cache.db", "database"],
  ["slides.pptx", "chart"],
  ["budget.xlsx", "spreadsheet"],
  ["report.docx", "richtext"],
  ["notes.rtf", "richtext"],
  ["track.mp3", "audio"],
  ["movie.mp4", "video"],
  ["photo.png", "image"],
  ["script.py", "code"],
  ["notes.txt", "text"],
  ["deps.lock", "lock"],
  ["secret.gpg", "lock"],
  ["manual.pdf", "pdf"],

  ["C:\\Users\\Alice\\Documents\\manual.pdf", "pdf"],
  ["C:\\Users\\Alice\\Projects\\script.py", "code"],
  ["C:\\Users\\Alice\\Pictures\\photo.png", "image"],
  ["/home/alice/data.json", "json"],
  ["/Users/alice/Documents/notes.txt", "text"],
  ["/var/tmp/bundle.zip", "archive"],

  ["PHOTO.PNG", "image"],
  ["Script.PY", "code"],
  ["DATA.JSON", "json"],
  ["Diagram.SVG", "svg"],
  ["DePs.LoCk", "lock"],
  ["C:\\Users\\Alice\\Downloads\\Manual.PDF", "pdf"],
  ["/home/alice/Music/Track.MP3", "audio"],

  ["report.unknownext", null],
  ["README", null],
  ["Makefile", null],
  [".gitignore", null],
  [".env", null],
  [".json", null],

  ["vector.svg", "svg"],
  ["raster.png", "image"],
  ["vector.svg.png", "image"],
  ["raster.png.svg", "svg"],

  ["config.json", "json"],
  ["config.jsonc", "json"],
  ["notebook.ipynb", "json"],
  ["script.py", "code"],
  ["config.json.py", "code"],
  ["script.py.json", "json"],
];

for (const [index, [fileName, expectedType]] of cases.entries()) {
  const actualType = getFileIconType(fileName);
  assert.equal(
    actualType,
    expectedType,
    `case ${index + 1}: ${JSON.stringify(fileName)} expected ${String(expectedType)}, received ${String(actualType)}`,
  );
}

let checks = cases.length;

const nodeRequire = createRequire(import.meta.url);
const React = nodeRequire("react");
const { renderToStaticMarkup } = nodeRequire("react-dom/server");

const rawSvgPlugin = {
  name: "raw-svg",
  setup(buildContext) {
    buildContext.onResolve({ filter: /\.svg\?raw$/ }, (args) => ({
      path: path.resolve(args.resolveDir, args.path.slice(0, -4)),
      namespace: "raw-svg",
    }));
    buildContext.onLoad({ filter: /.*/, namespace: "raw-svg" }, async (args) => ({
      contents: await readFile(args.path, "utf8"),
      loader: "text",
    }));
  },
};

const componentEntryPoint = path.join(
  projectRoot,
  "src",
  "components",
  "FileTypeIcon.tsx",
);
const componentBuildResult = await build({
  entryPoints: [componentEntryPoint],
  bundle: true,
  format: "cjs",
  platform: "node",
  jsx: "automatic",
  external: [
    "react",
    "react/jsx-runtime",
    "react/jsx-dev-runtime",
    "react-dom",
    "react-dom/server",
  ],
  plugins: [rawSvgPlugin],
  write: false,
  logLevel: "silent",
});

const componentOutput = componentBuildResult.outputFiles[0];
assert.ok(componentOutput, "esbuild did not produce a FileTypeIcon bundle");

const componentModule = { exports: {} };
new Function("require", "module", "exports", componentOutput.text)(
  nodeRequire,
  componentModule,
  componentModule.exports,
);

const { FileTypeIcon } = componentModule.exports;
assert.equal(typeof FileTypeIcon, "function", "FileTypeIcon must be exported");

function renderIcon(props) {
  return renderToStaticMarkup(React.createElement(FileTypeIcon, props));
}

function renderedSvgTypeClasses(html) {
  return [...html.matchAll(/<svg\b[^>]*\bclass="([^"]*)"/g)]
    .flatMap((match) => match[1].split(/\s+/))
    .filter((name) => name.startsWith("lucide-file-"));
}

function renderedOuterStyle(html) {
  const openingTag = html.match(/^<span\b[^>]*>/)?.[0] ?? "";
  const cssText = openingTag.match(/\bstyle="([^"]*)"/)?.[1] ?? "";
  return new Map(
    cssText
      .split(";")
      .filter(Boolean)
      .map((declaration) => {
        const separator = declaration.indexOf(":");
        return [declaration.slice(0, separator), declaration.slice(separator + 1)];
      }),
  );
}

function hasOuterSize(html, size) {
  const styles = renderedOuterStyle(html);
  return styles.get("width") === `${size}px` && styles.get("height") === `${size}px`;
}

const iconCases = [
  ["draw.canvas", "canvas"],
  ["slides.pptx", "chart"],
  ["script.py", "code"],
  ["schema.sql", "database"],
  ["photo.png", "image"],
  ["data.json", "json"],
  ["deps.lock", "lock"],
  ["README.md", "markdown"],
  ["manual.pdf", "pdf"],
  ["report.docx", "richtext"],
  ["budget.xlsx", "spreadsheet"],
  ["diagram.svg", "svg"],
  ["notes.txt", "text"],
  ["movie.mp4", "video"],
  ["bundle.zip", "archive"],
  ["track.mp3", "audio"],
];

for (const [fileName, type] of iconCases) {
  const html = renderIcon({ fileName });
  assert.deepEqual(
    renderedSvgTypeClasses(html),
    [`lucide-file-${type}`],
    `${fileName} should render the ${type} svg`,
  );
  checks += 1;

  assert.match(
    html,
    /^<span\b[^>]*\baria-hidden="true"/,
    `${fileName} should render aria-hidden="true"`,
  );
  checks += 1;

  const sizedHtml = renderIcon({ fileName, size: 32 });
  assert.ok(
    hasOuterSize(sizedHtml, 32),
    `${fileName} should apply the requested size`,
  );
  checks += 1;
}

const unknownHtml = renderIcon({ fileName: "artifact.unknownext", size: 40 });

assert.match(unknownHtml, /<svg\b/, "unknown files should render the fallback svg");
checks += 1;

assert.deepEqual(
  renderedSvgTypeClasses(unknownHtml),
  [],
  "unknown files should not render a known type identifier",
);
checks += 1;

assert.ok(
  hasOuterSize(unknownHtml, 40),
  "unknown files should apply the requested outer size",
);
checks += 1;

assert.match(
  unknownHtml,
  /<svg\b[^>]*\bwidth="40"[^>]*\bheight="40"/,
  "unknown files should apply the requested fallback icon size",
);
checks += 1;

const injectedFileName = 'INJECTION_MARKER<script>alert("file")</script>.png';
const injectedHtml = renderIcon({ fileName: injectedFileName });

assert.ok(
  !injectedHtml.includes("<script"),
  "file names must not inject a script element",
);
checks += 1;

assert.ok(
  !injectedHtml.includes("&lt;script") &&
    !injectedHtml.includes("INJECTION_MARKER") &&
    !injectedHtml.includes("alert"),
  "file names must not be included in rendered markup",
);
checks += 1;

console.log(`verify-file-types: ${checks} checks passed`);
