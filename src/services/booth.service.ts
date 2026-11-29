import type { BoothListQuery, BoothSummary } from '../models/booth.model.js';
import * as boothRepository from '../repositories/booth.repository.js';

export function listBooths(query: BoothListQuery): Promise<BoothSummary[]> {
  return boothRepository.findAll(query);
}

export function listFeaturedBooths(): Promise<BoothSummary[]> {
  return boothRepository.findFeatured();
}
