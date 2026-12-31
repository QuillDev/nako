# Inter has no italic here, so lean its regular and semibold faces 12 degrees, as the Rust app does while drawing.
import math,sys
from fontTools.ttLib import TTFont
from fontTools.pens.ttGlyphPen import TTGlyphPen
from fontTools.pens.transformPen import TransformPen
from fontTools.pens.recordingPen import DecomposingRecordingPen
d=sys.argv[1]; k=math.tan(math.radians(12))
for src,dst in [('Inter-Regular','Inter-Oblique'),('Inter-SemiBold','Inter-SemiBoldOblique')]:
    f=TTFont(f'{d}/{src}.ttf'); gs=f.getGlyphSet(); new={}
    for n in f.getGlyphOrder():
        rec=DecomposingRecordingPen(gs); gs[n].draw(rec); pen=TTGlyphPen(None); rec.replay(TransformPen(pen,(1,0,k,1,0,0))); new[n]=pen.glyph()
    for n,g in new.items(): f['glyf'][n]=g
    for t in ('fpgm','prep','cvt ','gasp','hdmx','DSIG'):
        if t in f: del f[t]
    for n in f.getGlyphOrder():
        g=f['glyf'][n]; g.recalcBounds(f['glyf']); f['hmtx'][n]=(f['hmtx'][n][0],getattr(g,'xMin',0) or 0)
    f['post'].italicAngle=-12; f['head'].macStyle|=2; f['OS/2'].fsSelection=(f['OS/2'].fsSelection&~64)|1
    f.save(f'{d}/{dst}.ttf')
