import type { Hit } from '../models.js';

export interface SearchOptions {
  pages?: number;
  gl?: string;
  hl?: string;
  /** 回报实际翻页数（可能因结果不足提前停），供调用方记录。 */
  onPagesFetched?: (pages: number) => void;
}

export interface Retriever {
  search(query: string, opts?: SearchOptions): Promise<Hit[]>;
}
