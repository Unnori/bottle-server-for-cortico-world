import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // 文件串行运行，隔离每组临时数据库；HTTP 集成测试仅监听本机随机端口。
    fileParallelism: false,
  },
});
