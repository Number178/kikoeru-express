/** audioProcessor 的 ffmpeg 调用：直接对本地 sine fixture 调用，不涉网。 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { calculateLUFS, calculateLUFSReadOnly, getAudioPeaks } from '../../src/filesystem/audioProcessor';
import { createSineWav, hasFfmpeg } from '../helpers/media';

const ffmpegAvailable = hasFfmpeg();

describe('audioProcessor', { skip: ffmpegAvailable ? false : 'ffmpeg 不可用' }, () => {
  it('calculateLUFS 解析 loudnorm JSON', async () => {
    const fx = createSineWav(2);
    const result = (await calculateLUFS(fx.absPath)) as unknown as { input_i?: string; input_tp?: string };
    assert.ok(Number.isFinite(parseFloat(result.input_i ?? '')), '应解析出 input_i');
  });

  it('calculateLUFSReadOnly 解析 ebur128 汇总（含 onProgress 探测时长分支）', async () => {
    const fx = createSineWav(2);

    const plain = (await calculateLUFSReadOnly(fx.absPath)) as unknown as { input_i?: string; output_i?: string };
    assert.ok(Number.isFinite(parseFloat(plain.input_i ?? '')), '应解析出 input_i');
    assert.equal(plain.output_i, '', '只读模式归一化字段为空');

    const percents: number[] = [];
    const withProgress = (await calculateLUFSReadOnly(fx.absPath, {
      onProgress: (p) => percents.push(p),
    })) as unknown as { input_i?: string };
    assert.ok(Number.isFinite(parseFloat(withProgress.input_i ?? '')), '带进度回调也应解析成功');

    // 显式传 durationSec 时不触发内部 probe
    const withDuration = (await calculateLUFSReadOnly(fx.absPath, {
      durationSec: 2,
      onProgress: () => {},
    })) as unknown as { input_i?: string };
    assert.ok(Number.isFinite(parseFloat(withDuration.input_i ?? '')), '显式时长也应解析成功');
  });

  it('getAudioPeaks 返回 ptsTime/peakLevel，样本过多时走 uniformSample', async () => {
    const fx = createSineWav(10);
    const peaks = await getAudioPeaks(fx.absPath, 1);
    assert.ok(Array.isArray(peaks) && peaks.length > 0, '应至少解析出一个电平点');
    assert.ok(peaks.length <= 200, '样本应被裁剪到 <=200');
    assert.ok(peaks.every((p) => Number.isFinite(p.ptsTime) && Number.isFinite(p.peakLevel)), '每个点都应是有限数');
  });
});
