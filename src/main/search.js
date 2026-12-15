'use strict';

const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');
const { helperExecutable } = require('./windows');

const emptyStatus = { state: 'idle', indexed: 0, skipped: 0, updatedAt: null, elapsedMs: 0, error: null };

class FileSearch {
  child = null;
  failure = null;
  closed = false;
  nextId = 0;
  pending = new Map();

  start() {
    const child = spawn(helperExecutable, ['file-search'], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    this.child = child;
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', data => { stderr = (stderr + data).slice(-2048); });
    child.stdin.on('error', error => this.stop(child, error));
    child.on('error', error => this.stop(child, error));
    child.on('close', () => this.stop(child, new Error(stderr.trim() || '文件索引服务已退出')));

    createInterface({ input: child.stdout }).on('line', line => {
      try {
        const { id, value } = JSON.parse(line);
        const pending = this.pending.get(id);
        if (pending?.child !== child) return;
        this.pending.delete(id);
        pending.resolve(value);
      } catch (error) {
        this.stop(child, error);
      }
    });
    return child;
  }

  stop(child, error) {
    if (this.child === child) {
      this.child = null;
      this.failure = error;
    }
    child.kill();
    for (const [id, pending] of this.pending) {
      if (pending.child !== child) continue;
      this.pending.delete(id);
      pending.resolve({ ...emptyStatus, state: 'error', error: error.message });
    }
  }

  request(command, options = {}) {
    if (this.closed || (this.failure && command !== 'refresh')) {
      return Promise.resolve({ ...emptyStatus, state: 'error', error: this.failure.message });
    }
    if (command === 'refresh') this.failure = null;
    let child;
    try {
      child = this.child || this.start();
    } catch (error) {
      this.failure = error;
      return Promise.resolve({ ...emptyStatus, state: 'error', error: error.message });
    }
    const id = ++this.nextId;
    return new Promise(resolve => {
      this.pending.set(id, { child, resolve });
      child.stdin.write(JSON.stringify({ id, command, ...options }) + '\n', error => {
        if (error) this.stop(child, error);
      });
    });
  }

  status() {
    return this.request('status');
  }

  async search({ query, limit, offset } = {}) {
    const options = {
      query: typeof query === 'string' ? query.slice(0, 512) : '',
      limit: Number.isInteger(limit) ? Math.max(1, Math.min(1000, limit)) : 300,
      offset: Number.isSafeInteger(offset) ? Math.max(0, Math.min(2147483647, offset)) : 0,
    };
    return { items: [], total: 0, limit: options.limit, offset: options.offset, ...await this.request('search', options) };
  }

  refresh() {
    return this.request('refresh');
  }

  close() {
    this.closed = true;
    this.failure = new Error('文件索引服务已关闭');
    if (this.child) this.stop(this.child, this.failure);
  }
}

module.exports = { fileSearch: new FileSearch() };
