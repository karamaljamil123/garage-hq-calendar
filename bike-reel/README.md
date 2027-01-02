# Bike reel

Turns a few photos of a motorcycle into a 12 second vertical reel: two seconds of the bike in a grey 3D program
with the question "How Realistic Is This?", a hard cut, then one unbroken walk around the same bike in falling snow.

## What you do

Open Claude Code on this repository, attach your photos and write **make the bike reel with these**.

Take the photos in daylight, with the whole bike in the picture and nothing in front of it. "Right" is the side of
your right hand when you sit on the bike.

1. from the front at an angle, standing at the bike's front right
2. the whole right side
3. from behind at an angle, standing at the bike's rear right
4. the headlight, close
5. the rear wheel, close

The first three matter most. Number 1 is also the bike you see in the opening, so make it the sharpest one.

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
| 8. Put the bike from photo 1 into the grey 3D view | `opening.py` | nothing |
| 9. Join both parts, add the text, film look and sound | `finish.py` | nothing |

```
pip install numpy pillow pillow-heif scipy opencv-python-headless onnxruntime py7zr      # and ffmpeg

python letters.py --clip front.jpg --out front_blank.jpg --plate 300,560,470,585,465,628,296,600      # every photo, also without a plate

python even.py --clip clip.mp4 --out even.mp4
python onetake.py find even.mp4 work/          # lists the jumps; none: go on with even.mp4
python onetake.py look work/                   # after checking the points in work/joins.json
python onetake.py join work/ one_take.mp4
python letters.py --clip one_take.mp4 --out plain.mp4 --spot 100:94-123:247,1125,259,1125,243,1196,231,1191
python flow.py --clip plain.mp4 --out flow.mp4
python snow.py --clip flow.mp4 --out snow.mp4
python opening.py --photo front.jpg --out opening/ --fps 30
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
| vidIQ | MiniMax H3, 768p | 60 credits (a 480p draft: 30) |

Look at the finished clip in full size before going on: colour, lettering, lights, wheels and number of parts have to
match the photos. The scripts can hide a jump or a garbled name, but they can't repair a wrong bike.

### The prompt for the clip

Fill in the brackets and add three to five photos as references. 10 seconds, 9:16, no voice.

> One single unbroken phone recording of a parked motorcycle in a silent snowy spruce forest. The motorcycle is exactly
> the one in the reference pictures: [maker, model, colour, and the five things that make it recognisable]. Nothing on it
> is added, left out or redesigned.
>
> Somebody holds a phone at chest height and simply keeps walking: from a few steps in front of the bike, closely past its
> glowing headlight, along its right side, past the rear wheel and out behind it, where the phone looks back at the whole
> bike. The recording runs from the first step to the last, so every view grows out of the one before it: the headlight
> slides out of the picture on the right while [first part behind it] comes in from the left, then [next part], then
> [next part], then the snow-packed rear wheel. Small steps and a little sway of the wrist, slow at first, brisker along
> the side, slow again while stepping back. The bike stands still, its front wheel towards the right edge of the picture,
> and the camera stays on its right side.
>
> A narrow clearing between old spruces bent under snow: trunks of different thickness, bare twigs, a half-buried fallen
> trunk, ankle-deep trodden snow, one tyre track leading to the rear wheel. It snows steadily: flakes near and far drift
> past all the time, some large and blurred close to the lens.
>
> Bright soft winter daylight, a pale sky that is slightly too bright, a low pale gold sun behind the trees that gives the
> bike a bright edge. The bike is clearly lit, its lights are on and glow softly in the haze. Wet snow lies in small clumps
> on [seat, tank, other flat parts], water drops on the paint, a little road dirt. Shallow focus that breathes, slight
> motion blur, fine noise. Sound: quiet forest, soft steps in snow, light wind.
>
> One shot. No cut, no fade, no jump, the same place and the same light throughout. No people, no other vehicles, no text
> and no lettering that is not on the bike.

Never write seconds or shot numbers into it. The first prompt for the green BMW did ("0 to 2 seconds: ..."), and the clip
jumped three times, close to those seconds. `onetake.py` closed the jumps.
