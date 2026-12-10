import { BadRequestException } from "@nestjs/common";
import { Types } from "mongoose";

export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

export function parsePage(limit?: string, before?: string): {
  limit: number;
  before?: Types.ObjectId;
} {
  const parsedLimit = limit === undefined ? 50 : Number(limit);
  if (limit !== undefined && !/^\d+$/.test(limit)
    || !Number.isSafeInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 100) {
    throw new BadRequestException("limit deve essere un intero tra 1 e 100");
  }
  if (before !== undefined && !/^[0-9a-fA-F]{24}$/.test(before)) {
    throw new BadRequestException("before deve essere un ObjectId valido");
  }
  return {
    limit: parsedLimit,
    before: before === undefined ? undefined : new Types.ObjectId(before),
  };
}

export function pageDocuments<T extends { _id: Types.ObjectId }>(
  documents: T[],
  limit: number,
): Page<T> {
  const selected = documents.slice(0, limit);
  return {
    items: selected,
    nextCursor: documents.length > limit ? selected.at(-1)!._id.toHexString() : null,
  };
}
