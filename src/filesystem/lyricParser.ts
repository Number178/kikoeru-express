function parseLrc(textContent: string, isRemoveBlankLine = true) {
  const timeFieldExp = /^\[((\d+):)?(\d+):(\d+)\.(\d+)\]/;
  // x = /^\[((\d*):)?(\d+):(\d{2})\.(\d{2})\]/.exec("[23:33.43]")
  // (6) ['[23:33.43]', undefined, undefined, '23', '33', '43', index: 0, input: '[23:33.43]', groups: undefined]
  // x = /^\[((\d*):)?(\d+):(\d{2})\.(\d{2})\]/.exec("[33:23:33.43]")
  // (6) ['[33:23:33.43]', '33:', '33', '23', '33', '43', index: 0, input: '[33:23:33.43]', groups: undefined]

  // console.log("parseLrc content = \n", textContent)
  const lines = textContent
    .split(/\r\n|\n|\r/)
    .map((line: string) => line.trim())
    .map((line: string) => {
      let timeMatch = timeFieldExp.exec(line);
      if (!timeMatch) return null;

      const text = line.replace(timeFieldExp, '').trim();

      // 是否移除空歌词
      if (!text && isRemoveBlankLine) return null;

      const hour = timeMatch[2] === undefined ? 0 : parseInt(timeMatch[2]);
      const minute = parseInt(timeMatch[3]);
      const seconds = parseInt(timeMatch[4]);
      const hundredSeconds = parseInt(timeMatch[5]);

      return {
        time: hour * 60 * 60 * 1000 + minute * 60 * 1000 + seconds * 1000 + hundredSeconds * 10,
        text,
        extLrc: [] as unknown[],
      };
    })
    .filter((line): line is Exclude<typeof line, null> => line !== null);

  lines.sort((a, b) => {
    return a.time - b.time;
  });
  return lines;
}

function parseSrtOrVtt(text: string) {
  let lines = text.split("\n").map((l: string) => l.trim());
  let isVtt = lines[0] == 'WEBVTT';
  if (isVtt) { // 去掉vtt格式顶部的WEBVTT标记
    lines = lines.slice(1);
  }

  const timeParseRe = /((\d*):)?(\d*):(\d*)(\.|,)(\d*)\s*-->\s*((\d*):)?(\d*):(\d*)(\.|,)(\d*)/;
  const numberRe = /^\d*$/;
  const chunks: string[][] = [[]];
  // 按照空行分隔区块
  lines.forEach((line: string) => {
    if (line !== "") {
      chunks[chunks.length - 1].push(line);
    } else {
      chunks.push([]);
    }
  });
  const parsedLines = chunks
    .filter(c => c.length > 0)
    .map(c => {
      if (numberRe.test(c[0])) {
        c = c.slice(1); // 适配 srt 的序号
      }

      const parseResult = timeParseRe.exec(c[0]);
      if (!parseResult) return null;

      // vtt 有可能没有小时位，需要特别处理，下面的sp、ep表示 ((\d*):) 的整体匹配，sh、eh才表示小时位纯数字，有可能位undefined
      const [, , sh, sm, ss, , sms, , eh, em, es, _sep2, ems] = parseResult;
      const time: number = parseInt(sh || '0') * 60 * 60 * 1000 + parseInt(sm) * 60 * 1000 + parseInt(ss) * 1000 + parseInt(sms);
      const timeEnd: number = parseInt(eh || '0') * 60 * 60 * 1000 + parseInt(em) * 60 * 1000 + parseInt(es) * 1000 + parseInt(ems);
      const text = c.slice(1).join("\n");
      return {
        time,
        timeEnd,
        text,
        extLrc: [] as unknown[],
      };
    })
    .filter(c => c !== null);

  return parsedLines;
}

export {
  parseLrc,
  parseSrtOrVtt,
};
