interface TaskEntry<T> {
  task: () => Promise<T>;
  resolve: (value: T) => void;
  reject: (error?: Error) => void;
}

class TaskQueue {
  queue: TaskEntry<unknown>[];
  running: boolean;
  addedTaskCount: number;

  constructor() {
    this.queue = [];
    this.running = false;
    this.addedTaskCount = 0;
  }

  /**
   * 添加任务到队列
   * @param {Function} task 一个返回Promise的函数
   * @returns {Promise} 返回任务执行的结果
   */
  async add<T>(task: () => Promise<T>) {
    this.addedTaskCount++;
    console.log("add task to queue, count: ", this.addedTaskCount);
    return new Promise<T>((resolve, reject) => {
      // 将任务和其resolve/reject函数一起加入队列
      this.queue.push({ task, resolve, reject });
      
      // 如果队列没有在运行，开始执行
      if (!this.running) {
        this.runNext();
      }
    });
  }

  /**
   * 执行队列中的下一个任务
   */
  async runNext() {
    // 如果队列为空，设置running为false并返回
    if (this.queue.length === 0) {
      this.running = false;
      return;
    }

    // 设置running为true
    this.running = true;

    // 取出队列中的第一个任务
    const { task, resolve, reject } = this.queue.shift();

    try {
      // 执行任务
      const result = await task();
      // 任务成功，调用resolve
      resolve(result);
    } catch (error) {
      // 任务失败，调用reject
      reject(error);
    } finally {
      // 无论任务成功还是失败，都执行下一个任务
      this.runNext();
    }
  }

  /**
   * 获取当前队列长度
   * @returns {number} 队列长度
   */
  getLength() {
    return this.queue.length;
  }

  /**
   * 检查队列是否正在运行
   * @returns {boolean} 是否正在运行
   */
  isRunning() {
    return this.running;
  }

  /**
   * 清空队列
   */
  clear() {
    this.queue = [];
  }
}

// 导出一个单例实例
export const heavyTaskQueue = new TaskQueue(); // 给一些非常耗时的任务
export const lightTaskQueue = new TaskQueue(); // 较轻量级的任务，有些任务虽然不那么耗时，但是也不想让他们堆在一起立即执行，也不要放到heavyTaskQueue里等待太长时间
export const scanTaskQueue = new TaskQueue(); // 给一些扫描相关的任务，比如扫描文件夹，扫描文件等
