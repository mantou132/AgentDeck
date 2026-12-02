import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

const loadTs = (relativePath, deps = {}) => {
  const source = readFileSync(new URL(relativePath, import.meta.url), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.CommonJS },
  });
  const exports = {};
  vm.runInNewContext(outputText, {
    exports,
    require: (id) => deps[id] ?? {},
  });
  return exports;
};

const pathMod = loadTs('../src/lib/path.ts');
const filePreview = loadTs('../src/lib/file-preview.ts', { 'src/lib/path': pathMod });

test('getMediaKind and getMimeType classify audio and video files without matching dotless names', () => {
  for (const [path, kind, mime] of [
    ['/tmp/demo.mp4', 'video', 'video/mp4'],
    ['clips/CLIP.MOV', 'video', 'video/quicktime'],
    ['C:\\video\\demo.webm', 'video', 'video/webm'],
    ['/tmp/voice.mp3', 'audio', 'audio/mpeg'],
    ['~/Audio/memo.m4a', 'audio', 'audio/mp4'],
    ['track.WAV', 'audio', 'audio/wav'],
    ['song.flac', 'audio', 'audio/flac'],
    ['voice.opus', 'audio', 'audio/ogg'],
  ]) {
    assert.equal(filePreview.getMediaKind(path), kind, path);
    assert.equal(filePreview.getMimeType(path), mime, path);
  }

  for (const path of ['/tmp/photo.png', 'notes.md', 'archive.zip', '/tmp/mp4', '/tmp/.mp3', 'README']) {
    assert.equal(filePreview.getMediaKind(path), undefined, path);
  }
  assert.equal(filePreview.getMimeType('/tmp/mp4'), '');
  assert.equal(filePreview.getMimeType('/tmp/.mp3'), '');
});
