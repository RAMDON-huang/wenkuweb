# -*- coding: utf-8 -*-
"""生成 4 本示例 EPUB（EPUB3 + 竖排封面），供网页版书架演示。"""
import io, json, zipfile
from pathlib import Path
from PIL import Image, ImageDraw, ImageFont

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / 'samples'
OUT.mkdir(exist_ok=True)

FONT_FILE = r'C:\Windows\Fonts\msyhbd.ttc'
if not Path(FONT_FILE).exists():
    FONT_FILE = r'C:\Windows\Fonts\msyh.ttc'

BOOKS = [
    dict(
        slug='moon', title='月光航线', author='林见舟',
        chapters=[
            ('第一章 夜航', [
                '末班渡轮离开码头时，岸上的灯恰好一盏盏亮起来。夏遥把书合在膝上，听见风从翻起的纸页之间穿过。',
                '“你也在等月亮吗？”身旁的女孩问。她没有立刻回答。远处的城市正在慢慢后退，玻璃窗上映着一片柔和的光。原来有些告别，可以安静得像一次呼吸。',
                '女孩从口袋里拿出一张折过的地图，指尖停在没有名字的小岛上。“听说那里有一间书店，只在夜里开门。”',
                '渡轮轻轻摇晃，水面把灯光拉成细长的线。夏遥低头看了看手里的书，忽然觉得，今天的故事或许还没有结束。',
            ]),
            ('第二章 无名的岛', [
                '岛比想象中要小。码头上只有一盏灯，和一个写着“今日休业”的木牌。',
                '他们沿着石阶往上走，路边是湿漉漉的野草。书店在坡顶，门虚掩着，暖黄的光从门缝里流出来，像谁留了一盏灯给迟到的人。',
                '柜台后面没有人。书架一直延伸到屋顶，每一本书的脊背上都写着日期，而不是书名。',
                '夏遥抽出一本，翻开第一页，里面是他的字迹——那是他十七岁写在练习本背面的句子。',
            ]),
            ('第三章 归途', [
                '天亮之前，渡轮会再来一次。他们抱着各自找到的书，坐在码头上等。',
                '“你会把这里告诉别人吗？”女孩问。夏遥想了想，摇头。有些地方一旦被很多人知道，就会慢慢变得普通。',
                '远处的海面开始发白。灯一盏盏熄灭，像谁在收拾一场漫长的梦。',
                '很多年以后，夏遥仍然记得那一夜的风。它吹过书页，也吹过他还没来得及说出口的话。',
            ]),
        ],
    ),
    dict(
        slug='sea', title='玻璃海纪事', author='沈青梧',
        chapters=[
            ('第一章 潮汐线', [
                '气象站说，这片海每年只涨一次潮，时间在立秋之后。镇上的人都记得那条线，画在防波堤的第三块石头上。',
                '姜屿第一次见到那条线时，海水正漫过她的鞋面。她蹲下去，看见水里漂着一枚旧硬币，边缘被磨得发亮。',
                '“别捡。”身后有人说，“那是给海的东西。”',
                '她还是捡了。硬币在她掌心里慢慢变暖，像一颗很小的心脏。',
            ]),
            ('第二章 灯塔看守人', [
                '灯塔已经三十年没有亮过了。镇上的老人说，灯灭的那年，海就不再来。',
                '可是那天夜里，姜屿看见灯塔上有一点光，很弱，像有人在很深的地方划亮一根火柴。',
                '她沿着台阶往上走，每一层都落着灰。顶层只有一张桌子，桌上摊着一本没有写完的航海日志。',
                '最后一页写着同一句话，重复了很多遍：“请把灯留着。”',
            ]),
            ('第三章 退潮之后', [
                '潮水退去时，海床上露出许多东西：锈掉的钥匙、没有寄出的信、一只缺口的瓷碗。',
                '镇民们提着灯，在礁石之间走来走去。没有人说话，只听见水珠从衣角滴落的声音。',
                '姜屿把那枚硬币放回原来位置。海面轻轻动了一下，像有人在水下点了点头。',
                '第二天，灯塔亮了。很慢，很稳，一直亮到天亮。',
            ]),
        ],
    ),
    dict(
        slug='post', title='星尘邮局', author='顾南枝',
        chapters=[
            ('第一章 夜班', [
                '邮局在城的边缘，最后一班电车也不到这里。周砚值夜班，从晚上十点到早上六点。',
                '他主要的工作，是给一些寄不出去的信重新念一遍地址，再放回架子上。',
                '那天夜里，来了一位没有影子的客人。她递过一封信，信封上只写着一个字：等。',
                '“寄给谁？”周砚问。她笑了笑：“寄给十年以后的我。”',
            ]),
            ('第二章 收件人', [
                '信被放进一只深蓝色的铁盒。盖子上刻着一行小字：仅在星光足够时开启。',
                '周砚把铁盒放上最高的一层架子，回头时，客人已经不见了，柜台上留下一点凉意。',
                '日子照旧。信件来来去去，只有那只铁盒纹丝不动，像一枚被时间钉住的邮票。',
                '有一次停电，整间邮局暗下来。铁盒的缝隙里，漏出一点微弱的蓝光。',
            ]),
            ('第三章 回信', [
                '十年后的冬夜，周砚已经不在邮局工作了。他收到一封没有寄件人的信，纸张很旧，折痕深得像沟。',
                '信里只有一句话：“谢谢你替我保管那一天。”',
                '他走到窗边，城市上空有一层很薄的光。他想了很久，才想起来，那是一个关于等的故事。',
                '有些信永远不会被送达，但它们确实寄出去了。',
            ]),
        ],
    ),
    dict(
        slug='valley', title='风经过山谷', author='白川遥',
        chapters=[
            ('第一章 山口的邮筒', [
                '从镇上到山口要走四十分钟。路的尽头有一只绿色的邮筒，漆掉了一半，露出底下的铁。',
                '祖父说，从前这里每天有人来收信，后来人少了，一周来一次，再后来，只剩下风。',
                '七岁的遥把一封写给妈妈的信投进去，听见信纸落到底部，发出很轻的一声。',
                '“会有人收到吗？”祖父没有回答，只把她的围巾往上拉了拉。',
            ]),
            ('第二章 雨季', [
                '雨下了整整一个月。山上的水沿着石缝流下来，把邮筒周围冲出一圈浅浅的沟。',
                '遥每天放学都去看一眼。信还在，被水汽浸得软了，字迹像在慢慢散开。',
                '她开始怀疑，有些话是不是说出去就一定会消失。',
                '直到某个傍晚，她看见邮筒旁放着一张明信片，上面只写着：我很好，勿念。字迹不是妈妈的。',
            ]),
            ('第三章 下山', [
                '那年秋天，遥离开山谷，去很远的城市读书。临行前，她又往邮筒里投了一封信。',
                '这一次她没有写地址，只在信封上画了一阵风。',
                '很多年后她回来，邮筒还在。有人把它重新漆过，绿色很新，像刚长出来的一片叶子。',
                '她打开筒门，里面空空的。风从山口吹过，把她的头发吹到眼前。她却笑了。',
            ]),
        ],
    ),
    dict(slug='harbor', title='雾港来信', author='苏木', chapters=[
        ('第一章 潮声', ['港口的雾三天没有散。邮差把信塞进门缝时，屋里的人还在睡。',
                     '信上没有邮戳，只有一行被水汽晕开的字：这里的海，和你说的一样。']),
        ('第二章 回信', ['她写了很多遍开头，最后只留下一句：我看见了。',
                     '第二天雾散了。港口的钟敲了七下，像是替谁回答。']),
    ]),
    dict(slug='greenhouse', title='夏末的玻璃温室', author='雨宫琴', chapters=[
        ('第一章 温度', ['温室的玻璃上凝着水珠。她每天下午三点来，给那盆薄荷浇水。',
                     '他说植物其实听得见人说话。她笑他胡说，却开始每天多待十分钟。']),
        ('第二章 秋分', ['入秋以后，薄荷枯了一半。他要去很远的城市念书。',
                     '临走前他把钥匙留给她：替我照看它。她没有问归期。']),
    ]),
    dict(slug='train', title='夜行列车没有终点', author='森下遥', chapters=[
        ('第一章 车厢', ['凌晨两点的列车只坐了四个人。窗外的灯像被谁一颗颗摘走。',
                     '对面的人递来一张车票，说：下一站你可以下车，也可以不下。']),
        ('第二章 隧道', ['列车钻进隧道，车厢的灯闪了两下。黑暗里有人轻轻数着站名。',
                     '她数到第七个，忽然听见自己的名字。灯亮了，对面已经空了。']),
    ]),
    dict(slug='latitude', title='北纬三十度的信', author='白鸟千寻', chapters=[
        ('第一章 坐标', ['地图上那条线穿过很多城市，也穿过她住的小镇。',
                     '她写了一封信，按北纬三十度寄出去，没有写收件人。']),
        ('第二章 回音', ['三个月后，一封从海边寄来的信落在她桌上：我也在这条线上。',
                     '信里夹着一粒沙。她把沙放进玻璃瓶，摇一摇，听见很远的海。']),
    ]),
    dict(slug='catbook', title='旧书店的猫', author='冬野棲', chapters=[
        ('第一章 门铃', ['书店的门铃坏了很久。老板说，等有缘人来修。',
                     '那只三花猫每天趴在收银台上，看谁进来就眯起眼。']),
        ('第二章 常客', ['穿校服的女孩连着来了七天，只看不买。第八天她带来一条鱼干。',
                     '猫跳下来，领她到最里面的书架。那里放着一本没有名字的书。']),
    ]),
    dict(slug='ultramarine', title='群青色的暑假', author='相泽澪', chapters=[
        ('第一章 画室', ['群青是颜料的颜色，也是那年夏天海的颜色。',
                     '他画了一整面墙，画到暑假结束，也没有画完她的背影。']),
        ('第二章 开学', ['开学那天，她转学走了。画室的门锁上，钥匙不知去向。',
                     '多年后他回去，墙上的画已经褪色，只有海还是蓝的。']),
    ]),
    dict(slug='paperplane', title='纸飞机与台风天', author='桐生夏', chapters=[
        ('第一章 预警', ['台风要来的那天，全校提前放学。他折了一架纸飞机，从三楼放出去。',
                     '风把它托得很高，越过操场，落在她家的阳台上。']),
        ('第二章 停课', ['停课的两天里，雨一直没停。她在窗边等风小一点，好把飞机还回去。',
                     '第三天早上，她在楼道口看见他，浑身湿透，手里拿着一把伞。']),
    ]),
    dict(slug='belltower', title='无声的钟楼', author='九条凛', chapters=[
        ('第一章 铁梯', ['钟楼的铁梯锈得厉害，但还能爬。镇上没人记得钟是什么时候停的。',
                     '她数着台阶往上走，一共八十七级。顶端只有一口很旧的钟。']),
        ('第二章 回声', ['她伸手推了一下钟摆，没有声音。风从窗洞里穿过去。',
                     '可是下楼时，她分明听见一声很轻的响，像谁在很远的地方应了一声。']),
    ]),
]

COVER_W, COVER_H = 600, 860


def make_cover(title, author, index):
    img = Image.new('RGB', (COVER_W, COVER_H), '#1f2022')
    d = ImageDraw.Draw(img)
    # 底色渐变
    for y in range(COVER_H):
        k = y / COVER_H
        r = int(31 + 10 * (1 - k))
        g = int(32 + 8 * (1 - k))
        b = int(34 + 6 * (1 - k))
        d.line([(0, y), (COVER_W, y)], fill=(r, g, b))
    # 细边框
    d.rectangle([26, 26, COVER_W - 26, COVER_H - 26], outline=(96, 94, 88), width=1)

    f_title = ImageFont.truetype(FONT_FILE, 62)
    f_small = ImageFont.truetype(FONT_FILE, 17)
    f_micro = ImageFont.truetype('C:\\Windows\\Fonts\\consola.ttf', 15) if Path('C:\\Windows\\Fonts\\consola.ttf').exists() else ImageFont.truetype(FONT_FILE, 14)

    # 竖排书名
    step = 74
    total = step * len(title)
    y0 = (COVER_H - total) // 2 + 10
    x = COVER_W // 2 - 34
    for i, ch in enumerate(title):
        d.text((x, y0 + i * step), ch, font=f_title, fill=(246, 244, 238))

    # 编号
    d.text((COVER_W - 150, 48), f'NO.{index:03d}', font=f_micro, fill=(150, 148, 142))
    d.text((48, 48), 'WENKU8 / WEB', font=f_micro, fill=(150, 148, 142))

    # 作者竖排
    ax, ay = 62, COVER_H - 120
    for i, ch in enumerate(author):
        d.text((ax, ay - i * 24), ch, font=f_small, fill=(168, 165, 158))

    d.text((48, COVER_H - 62), f'WK-{index:05d}', font=f_micro, fill=(120, 118, 112))
    buf = io.BytesIO()
    img.save(buf, 'JPEG', quality=86)
    return buf.getvalue()


def xhtml(title, paras):
    body = '\n'.join(f'    <p>{p}</p>' for p in paras)
    return f'''<?xml version="1.0" encoding="utf-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" lang="zh-CN">
<head><meta charset="utf-8"/><title>{title}</title><link rel="stylesheet" href="../style.css"/></head>
<body>
{body}
</body>
</html>'''


def build(book, index):
    slug = book['slug']
    title, author = book['title'], book['author']
    path = OUT / f'{slug}.epub'
    chapters = book['chapters']
    n = len(chapters)

    with zipfile.ZipFile(path, 'w') as z:
        z.writestr('mimetype', 'application/epub+zip', compress_type=zipfile.ZIP_STORED)
        z.writestr('META-INF/container.xml', '''<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles>
</container>''', compress_type=zipfile.ZIP_DEFLATED)

        z.writestr('OEBPS/style.css', '''body { font-family: serif; line-height: 1.9; margin: 0; }
h1 { font-size: 1.1em; font-weight: 600; margin: 0 0 1.4em; letter-spacing: .08em; }
p { margin: 0 0 1em; text-indent: 0; }
''', compress_type=zipfile.ZIP_DEFLATED)

        cover_bytes = make_cover(title, author, index)
        (OUT / f'{slug}.jpg').write_bytes(cover_bytes)
        z.writestr('OEBPS/images/cover.jpg', cover_bytes, compress_type=zipfile.ZIP_DEFLATED)

        z.writestr('OEBPS/cover.xhtml', f'''<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml"><head><meta charset="utf-8"/><title>封面</title></head>
<body style="margin:0"><div style="text-align:center"><img src="images/cover.jpg" alt="{title}" style="max-width:100%"/></div></body></html>''',
                   compress_type=zipfile.ZIP_DEFLATED)

        items, spine, nav = [], [], []
        for i, (ct, paras) in enumerate(chapters, 1):
            name = f'text/c{i}.xhtml'
            z.writestr('OEBPS/' + name, xhtml(ct, paras), compress_type=zipfile.ZIP_DEFLATED)
            items.append(f'<item id="c{i}" href="text/c{i}.xhtml" media-type="application/xhtml+xml"/>')
            spine.append(f'<itemref idref="c{i}"/>')
            nav.append(f'<li><a href="text/c{i}.xhtml">{ct}</a></li>')

        z.writestr('OEBPS/nav.xhtml', f'''<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
<head><meta charset="utf-8"/><title>目录</title></head>
<body><nav epub:type="toc"><h1>目录</h1><ol>{''.join(nav)}</ol></nav></body></html>''',
                   compress_type=zipfile.ZIP_DEFLATED)

        z.writestr('OEBPS/content.opf', f'''<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="uid">urn:uuid:wenku8-web-{slug}</dc:identifier>
    <dc:title>{title}</dc:title>
    <dc:creator>{author}</dc:creator>
    <dc:language>zh-CN</dc:language>
    <meta property="dcterms:modified">2026-12-01T00:00:00Z</meta>
  </metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="cover" href="cover.xhtml" media-type="application/xhtml+xml"/>
    <item id="cover-img" href="images/cover.jpg" media-type="image/jpeg" properties="cover-image"/>
    <item id="css" href="style.css" media-type="text/css"/>
    {''.join(items)}
  </manifest>
  <spine>
    <itemref idref="cover"/>
    {''.join(spine)}
  </spine>
</package>''', compress_type=zipfile.ZIP_DEFLATED)

    return path, title, author


index = []
for i, b in enumerate(BOOKS, 1):
    p, t, a = build(b, i)
    index.append(dict(file=p.name, title=t, author=a))
    print('built', p.name, p.stat().st_size)

(OUT / 'index.json').write_text(json.dumps(index, ensure_ascii=False, indent=2), encoding='utf-8')
print('index written:', len(index))
