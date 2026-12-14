import type { BoothSummary } from '../models/booth-detail.model.js';
import type { BoothListQuery } from '../models/booth.model.js';
import * as boothRepository from '../repositories/booth.repository.js';

export function listBooths(query: BoothListQuery): Promise<BoothSummary[]> {
  return boothRepository.findAll(query);
}

export function listFeaturedBooths(): Promise<BoothSummary[]> {
  return boothRepository.findFeatured();
}
