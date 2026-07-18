import { describe, it, expect } from 'vitest';
import { normalizeCategory, repoMatchesName, parseGithubRepo, ghRateIntervals } from '../src/github/enrich.js';

describe('normalizeCategory', () => {
  it('英文/近义词归一化到定稿中文类别', () => {
    expect(normalizeCategory('decoder')).toBe('解码器');
    expect(normalizeCategory('framework')).toBe('框架');
    expect(normalizeCategory('DASHBOARD')).toBe('仪表盘');
    expect(normalizeCategory('logger')).toBe('日志');
    expect(normalizeCategory('receiver')).toBe('sdr_rx');
    expect(normalizeCategory('transmitter')).toBe('sdr_tx');
  });

  it('sdr_rx / sdr_tx 保留（大小写容错）', () => {
    expect(normalizeCategory('sdr_rx')).toBe('sdr_rx');
    expect(normalizeCategory('SDR_TX')).toBe('sdr_tx');
  });

  it('已是定稿中文的原样保留', () => {
    expect(normalizeCategory('解码器')).toBe('解码器');
    expect(normalizeCategory('仪表盘')).toBe('仪表盘');
  });

  it('空 / 未知一律回落 其他', () => {
    expect(normalizeCategory('')).toBe('其他');
    expect(normalizeCategory('   ')).toBe('其他');
    expect(normalizeCategory('other')).toBe('其他');
    expect(normalizeCategory('随便什么')).toBe('其他');
  });
});

describe('repoMatchesName', () => {
  it('名字确实对应的仓库通过', () => {
    expect(repoMatchesName('OpenWebRX', 'jketterl/openwebrx')).toBe(true);
    expect(repoMatchesName('dump1090', 'antirez/dump1090')).toBe(true);
    expect(repoMatchesName('GNU Radio', 'gnuradio/gnuradio')).toBe(true);
    expect(repoMatchesName('SDRangel', 'f4exb/sdrangel')).toBe(true);
  });

  it('泛名/不相关仓库被拒（防误绑高星仓库）', () => {
    expect(repoMatchesName('qle', 'jketterl/openwebrx')).toBe(false);
    expect(repoMatchesName('foobar', 'someone/openwebrx')).toBe(false);
  });

  it('短名(<4)要求仓库名段精确等于', () => {
    expect(repoMatchesName('fm', 'user/fm')).toBe(true);
    expect(repoMatchesName('fm', 'user/fmradio')).toBe(false);
  });
});

describe('ghRateIntervals', () => {
  it('有 token 用较快间隔，无 token 显著放慢防 403', () => {
    const withTok = ghRateIntervals(true);
    const noTok = ghRateIntervals(false);
    expect(withTok.search).toBeLessThan(noTok.search);
    expect(withTok.core).toBeLessThan(noTok.core);
    expect(withTok.search).toBeGreaterThanOrEqual(2000); // 认证 search 30/min 上限
    expect(noTok.core).toBeGreaterThanOrEqual(60000); // 未认证 core 60/时
  });
});

describe('parseGithubRepo', () => {
  it('从 github URL 解析 owner/repo', () => {
    expect(parseGithubRepo('https://github.com/jketterl/openwebrx')).toEqual({ owner: 'jketterl', repo: 'openwebrx' });
  });

  it('去掉 .git 后缀', () => {
    expect(parseGithubRepo('https://github.com/a/b.git')).toEqual({ owner: 'a', repo: 'b' });
  });

  it('非 github / 空返回 null', () => {
    expect(parseGithubRepo('https://gitlab.com/x/y')).toBeNull();
    expect(parseGithubRepo(null)).toBeNull();
    expect(parseGithubRepo(undefined)).toBeNull();
  });
});
