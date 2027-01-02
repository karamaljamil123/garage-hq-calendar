---
name: bike-reel
description: Makes the 12 second "How Realistic Is This?" reel from photos of a motorcycle - the bike in a grey 3D view, a hard cut, then one unbroken walk around it in falling snow. Use when someone attaches photos of a bike and wants this reel, the snow video, or "the same video" with another bike.
---

# Bike reel

`bike-reel/README.md` has the commands, the prompt and the photo list. This is the order of work.

1. **Look at the photos.** Needed are front right at an angle, the whole right side, and rear right at an angle. If one of
   them is missing, ask for it once and say why. Write down what makes this bike recognisable: maker, model, colours,
   lettering and where it is, shape of the headlight, wheels, exhaust or battery, added parts. Look up the model's facts if
   a part is unclear. Never invent a part.
2. **Protect the owner.** Before a photo goes to any outside service, cover number plates, faces and house numbers in a
   copy, and take the location data out. Run every photo through `letters.py`, with `--plate` where there is something
   to cover; it also turns an iPhone's HEIC into JPG. If the plate shows in the front photo, use the covered copy for the
   opening too. Keep the originals out of the repository.
3. **Say the price, then wait.** Every clip costs credits. Name the service, the price and what is left, and start only
   after a yes. One clip per yes.
4. **Make the clip** with the prompt in the README: 10 seconds, 9:16, the three to five best photos as references. Fill in
   the brackets. Never write seconds or shot numbers into the prompt: the model then cuts at exactly those moments.
5. **Check the clip against the photos** in full size: colour, lettering, lights, wheels, number of parts. Wrong bike: say
   so and name the price of another try.
6. **`even.py`**, always: it puts back pictures the service has dropped. Then **`onetake.py find`**. No jumps: go on.
   Jumps: look at `pair_N.png`, correct the points in `joins.json`, run `look`, and when nothing is doubled any more
   `join`.
7. **`letters.py`**, if lettering is garbled: brighten the pictures before looking for it, calipers and the tail are the
   usual places. **`flow.py`**, always: one even pace from the first step to the last, as if you were walking there. It
   takes minutes, so run it in the background. **`snow.py`** without settings, if little snow falls or the bike is dark;
   the black parts must stay black. **`opening.py`** with the front photo, at the frame rate of the clip. **`finish.py`**.
8. **Check the reel**: 12.0 s, cut at exactly 2.0 s, text inside the picture, no jump after the cut, bike the same before
   and after the cut, sound neither silent nor distorted. Look at ten stills in full size.
9. **Hand it over** with the file, and say: use the original reel's sound in Instagram (the cut fits it), mark it as made
   with AI, and what in the picture is not like the real bike.

Run one cut-out at a time: the model needs several gigabytes of memory. Nothing is posted anywhere without being asked.
