# Bike reel

Turns a few photos of a motorcycle into a 12 second vertical reel: two seconds of the bike in a grey 3D program
with the question "How Realistic Is This?", a hard cut, then one unbroken walk around the same bike in falling snow.

## What you do

Open Claude Code on this repository, attach your photos and write **make the bike reel with these**.

Walk half-way around the bike's right side and stop five times for a photo. "Right" is the side of your right hand when
you sit on the bike.

1. straight from the front
2. the front right corner
3. the whole right side
4. the rear right corner
5. straight from behind

Stay the same few steps away, hold the phone as high as the headlight, and have the whole bike in every picture with nothing
in front of it. Daylight without hard sun is best. The camera in the reel walks the same way, and whatever no photo shows
is made up by the video service. Number 2 is also the bike you see in the opening, so make it the sharpest one.

Before you post: on the reel you are copying, tap the sound and choose "Use audio". The cut in this reel is at exactly
2.0 seconds, like in the original, so the sound fits. Mark the reel as made with AI when you post it.

## How it is made

| Step | With | Costs |
|---|---|---|
| 1. Blank the number plate in the photos | `letters.py --plate` | nothing |
| 2. Make a 10 second clip of the bike in the snow from the photos | a video service, see below | credits |
| 3. Put back pictures the service has dropped | `even.py` | nothing |
| 4. Close the jumps, if the clip has any | `onetake.py` | nothing |
| 5. Smooth away garbled lettering, if there is any | `letters.py --spot` | nothing |
| 6. Give the camera one even walking pace | `flow.py` | nothing |
| 7. Add falling snow and a little more light | `snow.py` | nothing |
| 8. Put the bike from photo 2 into the grey 3D view | `opening.py` | nothing |
| 9. Join both parts, add the text, film look and sound | `finish.py` | nothing |

```
pip install numpy pillow pillow-heif scipy opencv-python-headless onnxruntime py7zr      # and ffmpeg

python letters.py --clip photo2.jpg --out photo2_blank.jpg --plate 300,560,470,585,465,628,296,600      # every photo, also without a plate

python even.py --clip clip.mp4 --out even.mp4
python onetake.py find even.mp4 work/          # lists the jumps; none: go on with even.mp4
python onetake.py look work/                   # after checking the points in work/joins.json
python onetake.py join work/ one_take.mp4
python letters.py --clip one_take.mp4 --out plain.mp4 --spot 100:94-123:247,1125,259,1125,243,1196,231,1191
python flow.py --clip plain.mp4 --out flow.mp4
python snow.py --clip flow.mp4 --out snow.mp4
python opening.py --photo photo2_blank.jpg --out opening/ --fps 30
python finish.py --opening opening/ --clip snow.mp4 --out reel.mp4 --bike-name "BMW S 1000 RR"
```

`even.py` is there because Canva's clip came with every 25th picture missing, which made the camera hitch once a second.

`find` suggests matching points for the two pictures around every jump and draws them into `work/pair_1.png`, `pair_2.png`
and so on. Where the view changes a lot it finds few or none; those points are set by hand in `work/joins.json`.

`letters.py` needs the corners of the plate or of the lettering in pixels. Video models often garble small lettering, on
brake calipers above all; a plain part looks better than a wrong name. On the green BMW it took six spots.

`flow.py` is what makes it feel like walking there. Generated clips creep, rush and nearly stop again; on the green BMW the
speed changed 3.4 times over within a quarter of a second, and 1.3 times at most afterwards. It takes six minutes or more.
It comes before `snow.py`, so that the flakes fall at their own speed.

`snow.py` needs no settings. With `--amount 2` the snow covers the bike in the close views; `--amount 0.7` is a little calmer.

Every script explains itself at the top of its file. Three models are fetched on first use and kept in
`~/.cache/bike-reel`: one cuts out the bike (224 MB), one sees how far away things are (99 MB), one draws missing
pictures (23 MB).

### Where the clip comes from

Any video service works that takes three or more reference pictures and makes 10 seconds in 9:16. Used so far:

| Service | Model | 10 seconds cost (January 2027) |
|---|---|---|
| Canva | h3max, 768p | part of the plan's monthly AI allowance; the free one is used up after a clip or two |
| vidIQ | MiniMax H3 | 30 credits for a 480p draft, 20 more to finish that draft in 1080p; 60 for 768p straight away |

Take the draft first: you see the walk and the bike before paying for the rest.

Look at the finished clip in full size before going on: colour, lettering, lights, wheels and number of parts have to
match the photos. The scripts can hide a jump or a garbled name, but they can't repair a wrong bike.

### The prompt for the clip

Add the five photos as references, in the order of the list, and fill in the brackets. 10 seconds, 9:16, no voice. vidIQ
takes up to 4,000 characters. `prompts/` has it filled in for a green BMW S 1000 RR and a black Surron Ultra Bee.

> Image 1 to Image [number of photos] all show one and the same real motorcycle from different sides. They are object
> references: they fix only how it looks, and their backgrounds are not used. It is a [colour, maker, model, kind of
> motorcycle], with [five to seven features that can be seen in the photos], and on its right side [two or three parts
> that only the right side has]. Its shape, proportions, colours, wheels, tyres, stickers, lettering and every fitted
> part are exactly those in the images and stay so from the first frame to the last. The images decide how the
> motorcycle looks; the forest, the snow and the light come from this text.
>
> Live-action, photorealistic first-person walk in a real place, filmed as one continuous uncut take: in a quiet,
> snowy spruce forest the camera walks half-way around a parked motorcycle, from straight in front to straight behind.
> The take opens straight in front of the motorcycle, the front wheel and the [lit headlight, or nose with its two lit
> headlights] above it in the middle of the frame, with the camera already moving. From this first moment the camera
> performs an arc shot around the motorcycle with large amplitude, trucking left while panning right, around the front
> wheel and on to the side with the [one part that only the right side has, such as exhaust silencer or chain: look at
> the photo], which lies on the left of the frame at the start. It stays the same few steps away and keeps turning
> towards the motorcycle all the time. In the same unbroken movement it passes this whole side in one long, even
> sweep, shifting the front wheel to the right edge of the frame and bringing the rear wheel from the left edge to the
> middle. Still moving, the camera carries on around the rear wheel and arrives straight behind the motorcycle in the
> last frames: the rear tyre and [what else is seen from behind, such as the glowing red tail light] are in the middle
> of the frame, [a pair seen from behind: the two mirrors, or the two ends of the handlebar] show left and right above
> them, and [the part of the right side as seen from behind, such as the silencer] is low on the right. The pace is
> one even, natural walk from the first frame to the last. The camera stays steady at one height, level with the
> headlight. The full height of the motorcycle, from the tyres in the snow to the [highest part: handlebar, or top of
> the windscreen], stays in the frame all the way and fills about half of the height of the frame. The motorcycle
> stands still on its side stand; only the camera moves. The snowy trunks behind it pass through the frame from right
> to left with natural parallax, while the horizon stays level and the trunks stay upright. Old, uneven spruces bent
> under snow stand all around, softly out of focus in pale haze behind the sharp motorcycle; one tyre track leads
> through ankle-deep, trodden snow to the rear wheel. Soft, even winter daylight falls from the whole pale sky and is
> reflected by the bright snow, so that [how the colour should look: the red paint shines and every part is clear to
> see]. Light and exposure stay the same from the first frame to the last. Wet snow lies in small clumps on [three
> places where snow can lie, such as the tank, the seat and the front mudguard] and in the tread of the tyres, with
> drops of water on [the paint, or the plastic]. It looks like real footage from a cold winter day: natural colours,
> slight motion blur, fine image noise. The view contains only this motorcycle and the empty forest, in one uncut take
> to the last frame.
>
> overall_soundscape: Soft, regular footsteps in the snow continue over a light wind in the spruces and a quiet winter
> forest.
> non_diegetic_music: N/A

What the wording is for:

- **One walk, told once.** No seconds, no shot numbers, no list of views or parts. The first prompt for the green BMW had
  seconds in it ("0 to 2 seconds: ..."), and the clip jumped three times, close to those seconds. `onetake.py` closed the
  jumps, but it can't add the parts of the walk that are missing.
- **Left and right are said by what you see in the picture**, so that the camera goes round the side the photos show.
- **The whole height of the bike stays in the picture.** That keeps the distance; the model likes to come too close.
- **No falling snow.** `snow.py` adds it after `flow.py`, so the flakes keep their own speed.

This version has not been run yet. It rests on MiniMax's own guide and on what other people got out of the same model. A
whole half circle around a parked bike in one piece is a lot to ask, so look at the draft for a jump, for a walk that
stops at the side, and for a rear that is not your bike.
