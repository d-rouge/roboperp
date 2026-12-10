import type { Model, mongo } from "mongoose";
import type { BotRecord } from "./bot.schema.js";

export function updateBotSnapshot(
  model: Model<BotRecord>,
  filter: mongo.Filter<BotRecord>,
  update: mongo.UpdateFilter<BotRecord>,
) {
  // Mongoose's collection type loses this schema's string _id; the driver accepts it.
  const collection = model.collection as unknown as mongo.Collection<BotRecord>;
  return collection.updateOne(filter, update);
}
