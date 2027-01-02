---
name: bike-reel
description: Makes the 12 second "How Realistic Is This?" reel from photos of a motorcycle - the bike in a grey 3D view, a hard cut, then one unbroken walk around it in falling snow. Use when someone attaches photos of a bike and wants this reel, the snow video, or "the same video" with another bike.
---

# Bike reel

`bike-reel/README.md` has the commands, the prompt and the photo list. This is the order of work.

1. **Look at the photos.** Five are needed: straight from the front, front right corner, whole right side, rear right
   corner, straight from behind. If one is missing, ask for it once and say why: what no photo shows is made up. Front
   right, right side and rear right are the least that will do. Write down what makes this bike recognisable: maker,
   model, colours, lettering and where it is, shape of the headlight, wheels, exhaust or battery, added parts. Look up
   the model's facts if a part is unclear. Never invent a part.
2. **Protect the owner.** Before a photo goes to any outside service, cover number plates, faces and house numbers in
   a copy, and take the location data out. Run every photo through `letters.py`, with `--plate` where there is
   something to cover; it also turns an iPhone's HEIC into JPG. If the plate shows in the front photo, use the covered
   copy for the opening too. Keep the originals out of the repository.
3. **Say the price, then wait.** Every clip costs credits. Name the service, the price and what is left, and start
   only after a yes. One clip per yes. At vidIQ the cheap way is a 480p draft first, then finishing that same draft in
   1080p once the person likes it; say both prices.
4. **Make the clip** with the prompt in the README: 10 seconds, 9:16, the photos as references in the order of the
   list, each as a picture of its own, no collage and no picture of a forest. Fill in the brackets with what the
   photos show, and write the number of photos you really send. Never put seconds, shot numbers or a list of views
   into the prompt: the model then cuts at exactly those places. At vidIQ: photos in `ingredients`, `voiceover`
   "off_not_suited", `lookIntent` "described", no `scenes`, `look`, start or end frame. Ask with `quoteOnly` first;
   the answer must say one clip. If a service refuses the prompt, don't send it again unchanged: write "black electric
   off-road motorcycle" or the like in place of maker and model.
5. **Check the clip against the photos** in full size: colour, lettering, lights, wheels, number of parts, and whether
   the walk really gets from the front to the back. Wrong bike or half a walk: say so and name the price of another
   try.
6. **`even.py`**, always: it puts back pictures the service has dropped. Then **`onetake.py find`**. No jumps: go on.
   Jumps: look at `pair_N.png`, correct the points in `joins.json`, run `look`, and when nothing is doubled any more
   `join`.
7. **`letters.py`**, if lettering is garbled: brighten the pictures before looking for it, calipers and the tail are
   the usual places. **`flow.py`**, always: one even pace from the first step to the last, as if you were walking
   there. It takes minutes, so run it in the background. **`snow.py`** without settings; the black parts must stay
   black. If snow falls in the clip already, leave it out, and use `flow.py` only if the pace needs it, because it
   changes the speed of those flakes too. **`opening.py`** with the front right photo, at the frame rate of the clip.
   **`finish.py`**.
8. **Check the reel**: 12.0 s, cut at exactly 2.0 s, text inside the picture, no jump after the cut, bike the same
   before and after the cut, sound neither silent nor distorted. Look at ten stills in full size.
9. **Hand it over** with the file, and say: use the original reel's sound in Instagram (the cut fits it), mark it as
   made with AI, and what in the picture is not like the real bike.

Run one cut-out at a time: the model needs several gigabytes of memory. Nothing is posted anywhere without being asked.
