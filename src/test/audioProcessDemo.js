// 用于测试音频处理函数耗时的工具脚本，大部分为ai生成，目前只用于测试lufs计算函数，后期可用于测试其他功能
const audioProcessor = require('../../filesystem/audioProcessor');

// 测试结果存储
const testResults = [];

/**
 * 通用测试函数
 * @param {string} testName 测试名称
 * @param {Function} testFunction 测试函数
 * @param {string} filePath 音频文件路径
 */
async function runTest(testName, testFunction, filePath) {
  console.log(`开始测试: ${testName}`);
  
  const startTime = Date.now();
  let result = null;
  let error = null;
  
  try {
    result = await testFunction(filePath);
  } catch (err) {
    // 恢复 console.log
    console.log = console.log || (() => {});
    error = err;
  }
  
  const endTime = Date.now();
  const duration = (endTime - startTime) / 1000;
  
  // 记录测试结果
  testResults.push({
    testName,
    duration,
    result,
    error,
    success: !error
  });
  
  console.log(`完成测试: ${testName}`);
}

/**
 * 打印测试结果摘要
 */
function printTestSummary() {
  console.log('\n========================================');
  console.log('测试结果汇总');
  console.log('========================================\n');
  
  testResults.forEach((test, index) => {
    console.log(`${index + 1}. ${test.testName}`);
    console.log(`   耗时: ${test.duration.toFixed(3)} 秒`);
    
    if (test.success) {
      console.log(`   状态: 成功`);
      if (test.result) {
        console.log(`   计算结果:`, JSON.stringify(test.result, null, 2));
      }
    } else {
      console.log(`   状态: 失败`);
      console.log(`   错误: ${test.error.message}`);
    }
    console.log('');
  });
  
  // 性能对比
  const lufsTest = testResults.find(t => t.testName === 'calculateLUFS');
  const lufsSplitTest = testResults.find(t => t.testName === 'calculateLUFSSplit');
  
  if (lufsTest && lufsSplitTest && lufsTest.success && lufsSplitTest.success) {
    const speedup = lufsTest.duration / lufsSplitTest.duration;
    console.log('========================================');
    console.log('性能对比');
    console.log('========================================');
    console.log(`原始 calculateLUFS: ${lufsTest.duration.toFixed(3)} 秒`);
    console.log(`优化 calculateLUFSSplit: ${lufsSplitTest.duration.toFixed(3)} 秒`);
    console.log(`性能提升: ${speedup.toFixed(2)}x`);
    
    // 结果对比
    console.log('\n结果对比 (LUFS = input_i):');
    console.log(`原始方法 LUFS: ${lufsTest.result.input_i}`);
    console.log(`优化方法 LUFS: ${lufsSplitTest.result.input_i}`);
    const lufsDiff = parseFloat(lufsTest.result.input_i) - parseFloat(lufsSplitTest.result.input_i);
    console.log(`差异: ${lufsDiff.toFixed(2)} dB`);
  }
  
  console.log('\n========================================');
  console.log('测试完成');
  console.log('========================================\n');
}

/**
 * 运行所有测试
 * @param {string} filePath 音频文件路径
 */
async function runAllTests(filePath) {
  console.log(`测试文件: ${filePath}\n`);
  
  // 运行测试
  await runTest('calculateLUFS', audioProcessor.calculateLUFS, filePath);
  await runTest('calculateLUFSSplit', audioProcessor.calculateLUFSSplit, filePath);
  // await runTest('getAudioPeaks', audioProcessor.getAudioPeaks, filePath);
  
  // 打印测试结果
  printTestSummary();
}

// 从命令行参数获取音频文件路径
if (process.argv.length < 3) {
  console.error('请提供音频文件路径作为命令行参数');
  console.log('用法: node test/audioProcessDemo.js <音频文件路径>');
  process.exit(1);
}

const audioFilePath = process.argv[2];


// LUFS = input_i
/*
60分钟音频
calculateLUFS 耗时: 183.046 秒
计算结果: {
  input_i: '-37.43',
  input_tp: '-0.41',
  input_lra: '19.70',
  input_thresh: '-49.66',
  output_i: '-25.18',
  output_tp: '-2.00',
  output_lra: '10.50',
  output_thresh: '-36.20',
  normalization_type: 'dynamic',
  target_offset: '1.18'
}
*/
// testLUFS(audioFilePath);

/*
60分钟音频
calculateLUFSSplit 耗时: 20.969 秒
计算结果: {
  input_i: '-38.06',
  input_tp: '-10.63',
  input_lra: '19.50',
  input_thresh: '-50.24',
  output_i: '-24.91',
  output_tp: '-2.00',
  output_lra: '11.00',
  output_thresh: '-35.92',
  normalization_type: 'dynamic',
  target_offset: '0.91'
}
*/

// 运行所有测试
runAllTests(audioFilePath);
