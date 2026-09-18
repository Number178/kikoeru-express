import path from 'path';
import urljoin from 'url-join';

// work.dir and track.subtitle may contain '/' or '\' if they have subfolders
// ["RJ123456", "画像/好きな人?"] => ["RJ123456", "%E7%94%BB%E5%83%8F", "%E5%A5%BD%E3%81%8D%E3%81%AA%E4%BA%BA%3F"]
const encodeSplitFragments = (fragments: string[]) => {
  // On windows, replace "dir\RJ123456" => "dir/RJ123456"
  const expandedFragments = fragments.map((fragment: string) => fragment.replace(/\\/g, '/').split('/'));
  return expandedFragments.flat().map((fragment: string) => encodeURIComponent(fragment));
};

const joinFragments = (baseUrl: string, ...fragments: string[]) => {
  const pattern = new RegExp(/^https?:\/\//);
  const encodedFragments = encodeSplitFragments(fragments);

  // http(s)://example.com/
  if (pattern.test(baseUrl)) {
    return urljoin(baseUrl, ...encodedFragments);
  } else {
    // /media/stream/
    return path.join(baseUrl, ...fragments).replace(/\\/g, '/');
  }
};

/**
 * 处理 Windows 平台特殊字符
 * Windows 不允许在文件名中使用以下字符: ? # " < > |
 * 只修改最后的文件名，不改动文件夹路径
 * @param {string} filePath 原始文件路径
 * @returns {string} 处理后的安全文件路径
 */
function sanitizeFileNameForWindows(filePath: string) {
  // 只有在 Windows 平台上才处理
  if (process.platform !== 'win32') {
    return filePath;
  }
  
  const dir = path.dirname(filePath);
  const fileName = path.basename(filePath);
  
  // 替换 Windows 不允许的特殊字符
  const sanitizedFileName = fileName
    .replaceAll('?', '？')
    .replaceAll('"', '“')
    .replaceAll('<', '＜')
    .replaceAll('>', '＞')
    .replaceAll('|', '｜')
    .replace(/[?#"<>|]/g, '');
  
  return path.join(dir, sanitizedFileName);
}

export { joinFragments, sanitizeFileNameForWindows };