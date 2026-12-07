# PDF Editor

A private PDF editor that runs entirely in your browser. Files are never uploaded anywhere: opening, editing and saving all happen on your own machine.

## What it does

- **Organize pages:** merge several PDFs, drag pages to reorder, rotate, delete, and download selected pages as a new PDF
- **Edit:** add text (size, colour, bold), whiteout areas, highlight, and insert images
- **Sign:** draw or type a signature; recent signatures are remembered in this browser only
- **Fill forms:** type into a PDF's own form fields (text, checkboxes, radio buttons, dropdowns). Download keeps them editable, or tick **Flatten form** to lock the answers into the page
- Undo/redo, zoom, keyboard shortcuts

### Shortcuts

| Key | Action |
| --- | --- |
| `V` / `T` / `W` / `H` | Select / Text / Whiteout / Highlight tool |
| `Delete` | Delete the selected item |
| `Ctrl+Z` / `Ctrl+Y` | Undo / redo |
| `Ctrl+S` | Download |
| `Ctrl+scroll` | Zoom |
| `Esc` | Stop editing / back to Select |

## Run locally

No build step. ES modules need to be served over HTTP, so:

```
node serve.mjs
```

then open http://localhost:5173.

## How it works

- [pdf.js](https://github.com/mozilla/pdf.js) (Apache-2.0) renders the pages.
- [pdf-lib](https://github.com/Hopding/pdf-lib) (MIT) writes the output: it copies the original pages and draws your additions on top, so existing text stays real text.
- Both are vendored in `vendor/`, so the app works offline and has no external requests.

Code layout: `js/app.js` (UI), `js/doc.js` (page/annotation model and undo), `js/forms.js` (form fields), `js/exporter.js` (PDF output), `js/pdfview.js` (rendering), `js/signature.js` (signature dialog).

## Known limits

- Added text uses Helvetica, which covers Latin characters only; others are saved as `?`.
- Password-protected or encrypted PDFs can't be opened yet.
- Forms built with XFA (some government forms) and scripted fields (auto-calculated totals) aren't supported.
- "Whiteout" covers content visually; the original text underneath is still in the file. Don't rely on it to redact sensitive information.
