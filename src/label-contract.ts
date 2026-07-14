import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

export interface LabelContractDimension {
  type: 'single';
  nullable: boolean;
  classes: string[];
}

export interface ChunkingContract {
  common_invariants: string[];
  hard_split: string;
  split_cases: Array<{ text: string; units: string[] }>;
  pack_cases: Array<{ text: string; budget: number; chunks: string[] }>;
}

export interface LabelContract {
  version: number;
  dimensions: string[];
  null_value: number;
  boolean_classes: string[];
  parents: Record<string, string>;
  labels: Record<string, LabelContractDimension>;
  chunking: ChunkingContract;
}

const contractPath = resolve(process.cwd(), 'contracts/label-contract.json');
export const LABEL_CONTRACT = JSON.parse(
  readFileSync(contractPath, 'utf-8'),
) as LabelContract;
