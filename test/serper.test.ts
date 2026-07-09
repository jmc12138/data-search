import { describe, it, expect } from 'vitest';
import { parseSerperResponse, type SerperResponse } from '../src/retriever/serper-search.js';

describe('parseSerperResponse', () => {
  it('organic + knowledgeGraph + peopleAlsoAsk 全解析', () => {
    const j: SerperResponse = {
      organic: [
        { link: 'https://a.com', title: 'A', snippet: 'sa' },
        { link: 'https://b.com', title: 'B' },
      ],
      knowledgeGraph: { title: 'SDR', website: 'https://sdr-official.com', description: 'desc' },
      peopleAlsoAsk: [{ question: 'Q1?', link: 'https://q.com', snippet: 'sq' }],
    };
    const { hits, organicCount } = parseSerperResponse(j);
    expect(organicCount).toBe(2);
    expect(hits.length).toBe(4); // 2 organic + 1 kg + 1 paa
    expect(hits[0].url).toBe('https://a.com');
    expect(hits[2].url).toBe('https://sdr-official.com');
    expect(hits[2].title).toContain('知识图谱');
    expect(hits[3].url).toBe('https://q.com');
    expect(hits[3].title).toContain('问答');
  });

  it('knowledgeGraph 优先 website，缺失时用 descriptionLink', () => {
    const j: SerperResponse = {
      knowledgeGraph: { title: 'X', descriptionLink: 'https://x.com/desc' },
    };
    const { hits } = parseSerperResponse(j);
    expect(hits[0].url).toBe('https://x.com/desc');
  });

  it('knowledgeGraph 无任何 URL → 不产生 hit', () => {
    const j: SerperResponse = { knowledgeGraph: { title: 'NoUrl' } };
    const { hits } = parseSerperResponse(j);
    expect(hits).toEqual([]);
  });

  it('peopleAlsoAsk 无 link 的跳过', () => {
    const j: SerperResponse = {
      peopleAlsoAsk: [{ question: 'Q?' }, { question: 'Q2?', link: 'https://q2.com' }],
    };
    const { hits } = parseSerperResponse(j);
    expect(hits.length).toBe(1);
    expect(hits[0].url).toBe('https://q2.com');
  });

  it('空响应', () => {
    const { hits, organicCount } = parseSerperResponse({});
    expect(hits).toEqual([]);
    expect(organicCount).toBe(0);
  });

  it('过滤无 link 的 organic', () => {
    const j: SerperResponse = {
      organic: [{ title: 'no link' }, { link: 'https://ok.com' }],
    };
    const { hits, organicCount } = parseSerperResponse(j);
    expect(organicCount).toBe(1);
    expect(hits.length).toBe(1);
    expect(hits[0].url).toBe('https://ok.com');
  });
});
