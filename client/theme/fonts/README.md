# The app's fonts

Two families under the SIL Open Font License 1.1 (the `OFL-*.txt` beside them; neither declares a Reserved Font Name,
so the subsets keep their names). `al.css` names them; the daemon serves them at `/theme/fonts/`, and the mock-ups
reach the same files through `docs/ux/system/fonts`.

| File | Upstream | Source file, sha256 |
|---|---|---|
| `InterVariable.woff2` | Inter v4.1, `Inter-4.1.zip` (sha256 `9883fdd4a49d4fb66bd8177ba6625ef9a64aa45899767dde3d36aa425756b11e`) | `InterVariable.ttf`, `4989b125924991b90d05b2d16e0e388c48f7d5bb8b30539bbf9c755278d0ccaf` |
| `JetBrainsMono-Regular.woff2` | JetBrains Mono v2.304, `JetBrainsMono-2.304.zip` (sha256 `6f6376c6ed2960ea8a963cd7387ec9d76e3f629125bc33d1fdcd7eb7012f7bbf`) | `fonts/ttf/JetBrainsMono-Regular.ttf`, `a0bf60ef0f83c5ed4d7a75d45838548b1f6873372dfac88f71804491898d138f` |
| `JetBrainsMono-Bold.woff2` | the same | `fonts/ttf/JetBrainsMono-Bold.ttf`, `5590990c82e097397517f275f430af4546e1c45cff408bde4255dad142479dcb` |
| `JetBrainsMono-Italic.woff2` | the same | `fonts/ttf/JetBrainsMono-Italic.ttf`, `9d0a1f7a708e6af183f1193b7e81d40da294f5c67682c085d8401c60aac8ded4` |

Upstream: `https://github.com/rsms/inter/releases/tag/v4.1`, `https://github.com/JetBrains/JetBrainsMono/releases/tag/v2.304`.

## How they were made

Once, by hand, with fonttools 4.69.1 (`pyftsubset` and `fonttools`, with brotli for woff2), in the folder where both
zips were unpacked (Inter into `inter/`, JetBrains Mono into `jbm/`):

```sh
# Inter: the optical-size axis pinned at its text size (14) and the weight axis cut to 400–700, the weights al.css
# uses; that halves the file. Latin, Cyrillic, punctuation, arrows and the symbols the interface shows (⌘ ⌥ ⇧ ⌃ ▲ ●).
UI='U+0000-024F,U+0259,U+02B0-02FF,U+0300-036F,U+0370-03FF,U+0400-052F,U+1E00-1EFF,U+2000-206F,U+20A0-20CF,U+2100-214F,U+2190-21FF,U+2200-22FF,U+2300-23FF,U+25A0-25FF,U+2713,U+2717,U+FEFF,U+FFFD'
fonttools varLib.instancer inter/InterVariable.ttf opsz=drop wght=400:700 -o Inter-inst.ttf
pyftsubset Inter-inst.ttf --unicodes="$UI" --layout-features+=tnum,case --flavor=woff2 --output-file=InterVariable.woff2

# JetBrains Mono: the same ranges, plus what terminals draw: box drawing and blocks, symbols, dingbats, braille
# (spinners) and the powerline glyphs. A character the font lacks is drawn by the next font in the list.
MONO="$UI,U+2500-259F,U+2600-26FF,U+2700-27BF,U+2800-28FF,U+E0A0-E0D4"
for s in Regular Bold Italic; do
  pyftsubset "jbm/fonts/ttf/JetBrainsMono-$s.ttf" --unicodes="$MONO" --flavor=woff2 --output-file="JetBrainsMono-$s.woff2"
done
cp inter/LICENSE.txt OFL-Inter.txt; cp jbm/OFL.txt OFL-JetBrainsMono.txt
```
