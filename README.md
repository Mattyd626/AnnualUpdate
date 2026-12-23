# Annual Update

Make a printable A4 page of your year: photos around the edge, your words in the middle.

**Use it:** https://mattyd626.github.io/AnnualUpdate/

- Add photos with the button, by dragging them onto the page, or by pasting.
- **Auto layout** lines the edges of the page with them, uncropped and balanced. Photos with more faces are made larger. Photos may tuck under the text, but it keeps faces clear. It also picks the shape of the text box, unless you set the width yourself. Press it again for another arrangement.
- **Space around heads** sets how far the white around the text stays from faces.
- **Mark heads by hand** adds heads the detector missed, or removes ones it got wrong.
- Drag photos to move them, or drag the yellow corner to resize.
- Scroll over the page to zoom, and drag the green mat (or hold Space and drag) to move around. Drag the sidebar's edge to resize it.
- Click the text on the page to edit it there.
- The text sits on a blurred white copy of itself, so it stays readable over photos.
- **Save** keeps named pages in this browser. **Download to share** makes one file with the photos and text in it, which anyone can open with **Import a file**.
- **Print or save as PDF** gives one A4 page. In the print dialog, use paper size A4 and scale 100%.

Faces are found with a small model that runs in the browser, so Auto layout can keep the text off them.

Photos and text are saved in your browser only. Nothing is uploaded.

## Development

Plain HTML, CSS and JavaScript with no build step. Serve the folder, for example with
`python -m http.server`. (Opening `index.html` directly works too, but without face detection.)

- `layout.js`: the auto layout algorithm (pure geometry, explained at the top of the file)
- `faces.js`: face detection, using [YuNet](https://github.com/opencv/opencv_zoo/tree/main/models/face_detection_yunet)
  and [ONNX Runtime Web](https://onnxruntime.ai) 1.31.1 from `vendor/` (both MIT licensed)
- `app.js`: everything else
- `node --test`: layout tests, and a check that the `?v=` versions in `index.html` are current
  (after editing a script or stylesheet, it tells you the new value to use)

GitHub Pages serves the root of the `main` branch.
