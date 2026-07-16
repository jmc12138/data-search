import { describe, expect, it } from 'vitest';
import {
  buildRequestBody,
  isTritonEndpoint,
  parseServiceResponse,
  toPageLabel,
} from '../src/classification/qwen-classifier.js';

const TRITON_URL = 'http://127.0.0.1:8000/v2/models/qwen4b_classifier/infer';
const LEGACY_URL = 'http://127.0.0.1:8000/classify';

describe('Qwen4B 分类服务协议（Triton / 简易 serve.py 按 URL 自动识别）', () => {
  it('URL 含 /v2/models/ 识别为 Triton，否则为 serve.py', () => {
    expect(isTritonEndpoint(TRITON_URL)).toBe(true);
    expect(isTritonEndpoint(LEGACY_URL)).toBe(false);
  });

  it('Triton 请求体走 KServe v2 TEXT 张量，serve.py 走 {domain,title,text}', () => {
    expect(JSON.parse(buildRequestBody(TRITON_URL, 'a.com', 't', 'txt'))).toEqual({
      inputs: [{ name: 'TEXT', shape: [1, 1], datatype: 'BYTES', data: ['txt'] }],
    });
    expect(JSON.parse(buildRequestBody(LEGACY_URL, 'a.com', 't', 'txt'))).toEqual({
      domain: 'a.com',
      title: 't',
      text: 'txt',
    });
  });

  it('Triton 响应从 LABEL 张量取 JSON 字符串解析五维标签', () => {
    const label = { is_asset: true, asset_type: 'instance', is_discovery: false, discovery_type: null, role: 'online_instance' };
    const raw = {
      outputs: [{ name: 'LABEL', shape: [1, 1], datatype: 'BYTES', data: [JSON.stringify(label)] }],
    };
    expect(parseServiceResponse(TRITON_URL, raw)).toEqual(label);
  });

  it('serve.py 响应直接按五维标签解析', () => {
    const label = { is_asset: false, is_discovery: true, discovery_type: 'forum' };
    expect(parseServiceResponse(LEGACY_URL, label)).toEqual(label);
  });

  it('Triton 响应缺 LABEL 输出或标签非法时抛错', () => {
    expect(() => parseServiceResponse(TRITON_URL, { outputs: [] })).toThrow();
    expect(() => parseServiceResponse(TRITON_URL, {
      outputs: [{ name: 'LABEL', data: ['{"is_asset":"yes"}'] }],
    })).toThrow();
  });
});

describe('Qwen4B 分类服务响应 → PageLabel', () => {
  it('映射完整五维标签，缺 confidence 记 1，实体名/证据由规则补', () => {
    const label = toPageLabel({
      is_asset: true,
      asset_type: 'instance',
      is_discovery: false,
      discovery_type: null,
      role: 'online_instance',
    });
    expect(label).toEqual({
      is_asset: true,
      asset_type: 'instance',
      is_discovery: false,
      discovery_type: null,
      role: 'online_instance',
      entity_name: null,
      confidence: 1,
      evidence: 'qwen4b 分类器',
    });
  });

  it('沿用服务给的 confidence', () => {
    const label = toPageLabel({ is_asset: false, is_discovery: false, confidence: 0.42 });
    expect(label.confidence).toBe(0.42);
  });

  it('父维为 false 时子维归 null（normalizePageLabel）', () => {
    const label = toPageLabel({
      is_asset: false,
      asset_type: 'instance',
      is_discovery: false,
      discovery_type: 'forum',
      role: 'other',
    });
    expect(label.asset_type).toBeNull();
    expect(label.discovery_type).toBeNull();
  });

  it('未知枚举值（不在 taxonomy 里）落回 null，不写脏标签', () => {
    const label = toPageLabel({
      is_asset: true,
      asset_type: 'not_a_type',
      is_discovery: true,
      discovery_type: 'wiki',
      role: 'made_up_role',
    });
    expect(label.asset_type).toBeNull();
    expect(label.discovery_type).toBeNull();
    expect(label.role).toBeNull();
  });
});
