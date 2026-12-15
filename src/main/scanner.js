'use strict';

const path = require('node:path');
const { Worker } = require('node:worker_threads');
const { helperExecutable } = require('./windows');

function scanFiles(kind, roots, minimumSize, onProgress) {
  if (!Array.isArray(roots) || !roots.length ||
      roots.some(root => typeof root !== 'string' || !path.isAbsolute(root))) {
    return Promise.reject(new Error('没有可扫描的本地磁盘。'));
  }
  const normalRoots = new Map();
  for (const root of roots) {
    const absoluteRoot = path.resolve(root);
    normalRoots.set(process.platform === 'win32' ? absoluteRoot.toLowerCase() : absoluteRoot, absoluteRoot);
  }

  return new Promise((resolve, reject) => {
    const worker = new Worker(path.join(__dirname, 'file-scan-worker.js'), {
      workerData: { kind, roots: [...normalRoots.values()], minimumSize, helperExecutable },
    });
    let receivedResult = false;
    worker.on('message', ({ progress, result, error }) => {
      if (progress) onProgress?.(progress);
      if (result) {
        receivedResult = true;
        resolve(result);
      }
      if (error) reject(new Error(error));
    });
    worker.on('error', reject);
    worker.on('exit', () => {
      if (!receivedResult) reject(new Error('文件扫描未完成，请重试。'));
    });
  });
}

async function findBigFiles({ minMB = 100, roots } = {}, onProgress) {
  const minimumSize = Math.ceil(minMB * 1024 ** 2);
  if (!Number.isSafeInteger(minimumSize) || minimumSize <= 0) throw new Error('文件大小阈值无效。');
  return scanFiles('bigfiles', roots, minimumSize, onProgress);
}

function findDuplicates({ roots } = {}, onProgress) {
  return scanFiles('dup', roots, 1, onProgress);
}

module.exports = { findBigFiles, findDuplicates };

