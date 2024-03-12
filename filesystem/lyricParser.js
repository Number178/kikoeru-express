const { map } = require("bluebird");

const timeFieldExp = /^\[((\d+):)?(\d+):(\d+)\.(\d+)\]/;
// x = /^\[((\d*):)?(\d+):(\d{2})\.(\d{2})\]/.exec("[23:33.43]")
// (6) ['[23:33.43]', undefined, undefined, '23', '33', '43', index: 0, input: '[23:33.43]', groups: undefined]
// x = /^\[((\d*):)?(\d+):(\d{2})\.(\d{2})\]/.exec("[33:23:33.43]")
// (6) ['[33:23:33.43]', '33:', '33', '23', '33', '43', index: 0, input: '[33:23:33.43]', groups: undefined]

function parseLrc(textContent, isRemoveBlankLine = true) {
  // console.log("parseLrc content = \n", textContent)
  const lines = textContent
    .split(/\r\n|\n|\r/)
    .map(line => line.trim())
    .map(line => {
      let timeMatch = timeFieldExp.exec(line)
      if (!timeMatch) return null

      const text = line.replace(timeFieldExp, '').trim()

      // 是否移除空歌词
      if (!text && isRemoveBlankLine) return null

      const hour = timeMatch[2] === undefined ? 0 : parseInt(timeMatch[2])
      const minute = parseInt(timeMatch[3])
      const seconds = parseInt(timeMatch[4])
      const hundredSeconds = parseInt(timeMatch[5])

      return {
        time: hour * 60 * 60 * 1000 + minute * 60 * 1000 + seconds * 1000 + hundredSeconds * 10,
        text,
        extLrc: [],
      };
    })
    .filter(line => line !== null)

  lines.sort((a, b) => {
    return a.time - b.time
  })
  return lines;
}

module.exports = {
  parseLrc,
}