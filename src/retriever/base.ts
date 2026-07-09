import type { Hit } from '../models.js';

export interface SearchOptions {
  pages?: number;
  gl?: string;
  hl?: string;
}

export interface Retriever {
  search(query: string, opts?: SearchOptions): Promise<Hit[]>;
}
