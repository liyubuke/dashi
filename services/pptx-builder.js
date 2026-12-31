// services/pptx-builder.js
// Generates clean, executive-ready native .pptx files using pptxgenjs + matching Markdown speaker script.

let PptxGenJS = null;
try {
  PptxGenJS = require('pptxgenjs');
} catch {
  // Loaded once npm install completes
}

const PALETTE = {
  navy: '1E293B',
  primary: '2563EB',
  accent: '0F766E',
  bgLight: 'F8FAFC',
  white: 'FFFFFF',
  border: 'CBD5E1',
  textDark: '0F172A',
  textMuted: '64748B',
  softBlue: 'EFF6FF',
};

const FONT_FACE = 'PingFang SC';

/**
 * Builds a real .pptx Buffer + companion Markdown outline from structured deck JSON.
 * @param {object} deck - { deckTitle, subtitle, author, slides: [...] }
 */
async function buildPptxFromDeck(deck) {
  if (!PptxGenJS) {
    throw new Error('未安装 pptxgenjs 依赖，请先在项目目录运行 npm install');
  }

  const pptx = new PptxGenJS();
  pptx.layout = 'LAYOUT_WIDE'; // 13.33 x 7.5 in
  pptx.author = deck.author || '会中军师';
  pptx.title = deck.deckTitle || '会议汇报演示稿';

  const slides = Array.isArray(deck.slides) ? deck.slides : [];
  const totalPages = slides.length + 1;

  // Slide 1: Cover Slide
  const cover = pptx.addSlide();
  cover.background = { color: PALETTE.navy };
  cover.addShape(pptx.ShapeType.rect, {
    x: 0,
    y: 0,
    w: 0.28,
    h: 7.5,
    fill: { color: PALETTE.primary },
  });
  cover.addText(deck.deckTitle || '项目汇报与讨论方案', {
    x: 1.0,
    y: 2.1,
    w: 11.2,
    h: 1.5,
    fontFace: FONT_FACE,
    fontSize: 34,
    bold: true,
    color: PALETTE.white,
    valign: 'middle',
  });
  if (deck.subtitle) {
    cover.addText(deck.subtitle, {
      x: 1.0,
      y: 3.7,
      w: 10.6,
      h: 0.9,
      fontFace: FONT_FACE,
      fontSize: 18,
      color: 'CBD5E1',
    });
  }
  cover.addText(new Date().toLocaleDateString('zh-CN'), {
    x: 1.0,
    y: 6.5,
    w: 5,
    h: 0.4,
    fontFace: FONT_FACE,
    fontSize: 12,
    color: '94A3B8',
  });

  // Content Slides
  slides.forEach((s, idx) => {
    const slide = pptx.addSlide();
    slide.background = { color: PALETTE.bgLight };

    // Top accent bar & header
    slide.addShape(pptx.ShapeType.rect, {
      x: 0,
      y: 0,
      w: 13.33,
      h: 0.12,
      fill: { color: PALETTE.primary },
    });

    slide.addText(s.title || `第 ${idx + 1} 部分`, {
      x: 0.7,
      y: 0.35,
      w: 11.9,
      h: 0.65,
      fontFace: FONT_FACE,
      fontSize: 24,
      bold: true,
      color: PALETTE.textDark,
    });

    // Subtle divider line
    slide.addShape(pptx.ShapeType.rect, {
      x: 0.7,
      y: 1.05,
      w: 11.9,
      h: 0.02,
      fill: { color: PALETTE.border },
    });

    const layout = s.layout || (s.tableRows?.length ? 'table' : s.rightBullets?.length ? 'two_col' : 'bullets');

    if (layout === 'two_col' && (s.leftBullets?.length || s.rightBullets?.length)) {
      // Left card
      slide.addShape(pptx.ShapeType.roundRect, {
        x: 0.7,
        y: 1.3,
        w: 5.75,
        h: 4.7,
        fill: { color: PALETTE.white },
        line: { color: PALETTE.border, pt: 1 },
        rectRadius: 0.12,
      });
      slide.addText(s.leftTitle || '核心维度 A', {
        x: 0.95,
        y: 1.5,
        w: 5.25,
        h: 0.45,
        fontFace: FONT_FACE,
        fontSize: 16,
        bold: true,
        color: PALETTE.primary,
      });
      slide.addText(
        (s.leftBullets || []).map((b) => ({ text: String(b), options: { bullet: true, breakLine: true } })),
        {
          x: 0.95,
          y: 2.05,
          w: 5.25,
          h: 3.7,
          fontFace: FONT_FACE,
          fontSize: 14,
          color: PALETTE.textDark,
          paraSpaceAfter: 10,
          valign: 'top',
        }
      );

      // Right card
      slide.addShape(pptx.ShapeType.roundRect, {
        x: 6.85,
        y: 1.3,
        w: 5.75,
        h: 4.7,
        fill: { color: PALETTE.white },
        line: { color: PALETTE.border, pt: 1 },
        rectRadius: 0.12,
      });
      slide.addText(s.rightTitle || '核心维度 B', {
        x: 7.1,
        y: 1.5,
        w: 5.25,
        h: 0.45,
        fontFace: FONT_FACE,
        fontSize: 16,
        bold: true,
        color: PALETTE.accent,
      });
      slide.addText(
        (s.rightBullets || []).map((b) => ({ text: String(b), options: { bullet: true, breakLine: true } })),
        {
          x: 7.1,
          y: 2.05,
          w: 5.25,
          h: 3.7,
          fontFace: FONT_FACE,
          fontSize: 14,
          color: PALETTE.textDark,
          paraSpaceAfter: 10,
          valign: 'top',
        }
      );
    } else if (layout === 'table' && Array.isArray(s.tableRows) && s.tableRows.length > 0) {
      const headers = Array.isArray(s.tableHeaders) && s.tableHeaders.length ? s.tableHeaders : ['事项', '关键内容', '备注'];
      const rows = [
        headers.map((h) => ({
          text: String(h),
          options: { bold: true, fill: PALETTE.navy, color: PALETTE.white, fontFace: FONT_FACE, fontSize: 13 },
        })),
        ...s.tableRows.map((row, rIdx) =>
          (Array.isArray(row) ? row : [String(row)]).map((cell) => ({
            text: String(cell),
            options: {
              fill: rIdx % 2 === 0 ? PALETTE.white : PALETTE.softBlue,
              color: PALETTE.textDark,
              fontFace: FONT_FACE,
              fontSize: 12.5,
            },
          }))
        ),
      ];
      slide.addTable(rows, {
        x: 0.7,
        y: 1.35,
        w: 11.9,
        border: { type: 'solid', pt: 0.75, color: PALETTE.border },
        valign: 'middle',
        margin: 6,
      });
    } else {
      // Clean single-card bullet layout
      slide.addShape(pptx.ShapeType.roundRect, {
        x: 0.7,
        y: 1.3,
        w: 11.9,
        h: 4.7,
        fill: { color: PALETTE.white },
        line: { color: PALETTE.border, pt: 1 },
        rectRadius: 0.12,
      });
      const bullets = Array.isArray(s.bullets) && s.bullets.length ? s.bullets : ['（待补充要点）'];
      slide.addText(
        bullets.map((b) => ({ text: String(b), options: { bullet: true, breakLine: true } })),
        {
          x: 1.05,
          y: 1.55,
          w: 11.2,
          h: 4.2,
          fontFace: FONT_FACE,
          fontSize: 15.5,
          color: PALETTE.textDark,
          paraSpaceAfter: 12,
          valign: 'top',
        }
      );
    }

    // Bottom Key Takeaway Banner
    if (s.takeaway) {
      slide.addShape(pptx.ShapeType.roundRect, {
        x: 0.7,
        y: 6.18,
        w: 11.9,
        h: 0.65,
        fill: { color: PALETTE.softBlue },
        line: { color: 'BFDBFE', pt: 0.75 },
        rectRadius: 0.08,
      });
      slide.addText(`核心结论：${s.takeaway}`, {
        x: 0.9,
        y: 6.24,
        w: 11.5,
        h: 0.52,
        fontFace: FONT_FACE,
        fontSize: 13.5,
        bold: true,
        color: PALETTE.primary,
        valign: 'middle',
      });
    }

    // Footer page number
    slide.addText(`${idx + 2} / ${totalPages}`, {
      x: 11.6,
      y: 7.02,
      w: 1.0,
      h: 0.3,
      fontFace: FONT_FACE,
      fontSize: 10.5,
      color: PALETTE.textMuted,
      align: 'right',
    });

    if (s.speakerNotes) {
      slide.addNotes(String(s.speakerNotes));
    }
  });

  const buffer = await pptx.write({ outputType: 'nodebuffer' });

  // Companion Markdown speaker outline
  const mdLines = [
    `# ${deck.deckTitle || 'PPT 逐页大纲与讲稿'}`,
    deck.subtitle ? `> ${deck.subtitle}` : '',
    '',
  ];
  slides.forEach((s, idx) => {
    mdLines.push(`## 第 ${idx + 2} 页：${s.title}`);
    if (s.bullets?.length) s.bullets.forEach((b) => mdLines.push(`- ${b}`));
    if (s.leftBullets?.length) {
      mdLines.push(`**${s.leftTitle || '左栏'}**：`);
      s.leftBullets.forEach((b) => mdLines.push(`- ${b}`));
    }
    if (s.rightBullets?.length) {
      mdLines.push(`**${s.rightTitle || '右栏'}**：`);
      s.rightBullets.forEach((b) => mdLines.push(`- ${b}`));
    }
    if (s.takeaway) mdLines.push(`\n> **本页核心结论**：${s.takeaway}`);
    if (s.speakerNotes) mdLines.push(`\n**🗣️ 演讲参考词**：${s.speakerNotes}`);
    mdLines.push('');
  });

  return {
    buffer,
    scriptMarkdown: mdLines.join('\n'),
    slideCount: totalPages,
  };
}

module.exports = {
  buildPptxFromDeck,
};
