import fs from 'fs';
import path from 'path';

export class PersistentCache<T> {
  maxSize: number;
  cacheFile: string;
  persistScheduled: boolean;
  lastPersistTime: number;
  debounceInterval: number;
  cache: Map<string, T>;
  checker: (obj: unknown) => boolean;

  constructor(cacheFile: string, maxSize = 100, checker: (obj: unknown) => boolean = () => true) {
    // 配置
    this.maxSize = maxSize;
    this.cacheFile = cacheFile;
    this.checker = checker;

    this.persistScheduled = false;
    this.lastPersistTime = 0;
    this.debounceInterval = 5000; // 每5秒允许一次persist
    
    // 内存缓存
    this.cache = new Map();
    
    // 确保目录存在（同步）
    this.ensureCacheDirectory();

    this.load();
  }

  ensureCacheDirectory(): void {
    const dir = path.dirname(this.cacheFile);
    try {
      fs.mkdirSync(dir, { recursive: true });
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
    }
  }

  load(): void {
    try {
      const data = fs.readFileSync(this.cacheFile, 'utf8');
      const cachedEntries = JSON.parse(data) as Record<string, T>;
      
      // 加载时根据配置大小截取最近的数据
      const entries = Array.from(Object.entries(cachedEntries))
        .slice(0, this.maxSize)
        .filter(([_filePath, data]) => {
          // 检查数据完整性，可以用于后续往这里面添加新数据字段
          return this.checker(data);
        });
      
      this.cache = new Map(entries);
      console.log(`Loaded ${this.cache.size} items from cache`);
    } catch (err) {
      if (err.code === 'ENOENT') {
        // 文件不存在，初始化空缓存
        this.cache = new Map();
        console.log('No existing cache file found, starting with empty cache');
      } else {
        throw err;
      }
    }
  }

  set(key: string, obj: T): void {
    if (typeof key !== 'string') {
      throw new Error('Key must be a string');
    }

    // 如果key已存在，先删除以更新插入顺序
    if (this.cache.has(key)) {
      this.cache.delete(key);
    }
    
    // 检查大小并清理
    if (this.cache.size >= this.maxSize) {
      // 删除最早插入的项
      const firstKey = this.cache.keys().next().value;
      this.cache.delete(firstKey);
    }
    
    // 插入新数据（放在最后）
    this.cache.set(key, obj);
    
    // 同步持久化
    this.schedulePersist();
  }

  get(key: string): T | undefined {
    return this.cache.get(key);
  }

  has(key: string): boolean {
    return this.cache.has(key);
  }

  delete(key: string): boolean {
    const deleted = this.cache.delete(key);
    if (deleted) {
      this.schedulePersist();
    }
    return deleted;
  }

  clear(): void {
    this.cache.clear();
    return this.persist();
  }

  schedulePersist(): void {
    const now = Date.now();
    const timeSinceLastPersist = now - this.lastPersistTime;
    
    // 如果超过防抖间隔，立即持久化
    if (timeSinceLastPersist >= this.debounceInterval) {
      return this.persist();
    }
    
    // 如果已经有调度中的持久化，不需要重复调度
    if (this.persistScheduled) return;
    
    this.persistScheduled = true;
    
    // 调度在下个防抖窗口开始时执行
    const delay = this.debounceInterval - timeSinceLastPersist;
    setTimeout(() => {
      this.persistScheduled = false;
      this.persist();
    }, delay);
  }

  persist(): void {
    try {
      // 转换为普通对象以便JSON序列化
      const cacheObject: Record<string, T> = {};
      for (const [key, obj] of this.cache) {
        cacheObject[key] = obj;
      }
      
      const data = JSON.stringify(cacheObject, null, 2);
      
      // 原子写入：先写临时文件，再重命名（同步方式）
      const tempFile = `${this.cacheFile}.tmp`;
      fs.writeFileSync(tempFile, data);
      fs.renameSync(tempFile, this.cacheFile);
    } catch (err) {
      console.error('Failed to persist cache:', err);
    //   throw err;
    }
  }

  size(): number {
    return this.cache.size;
  }
}
