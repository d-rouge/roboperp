import { Module } from "@nestjs/common";
import { MongooseModule } from "@nestjs/mongoose";
import {
  CAPITAL_ALLOCATION_MODEL, CapitalAllocationSchema,
} from "./capital-allocation.schema.js";
import { CapitalAllocationService } from "./capital-allocation.service.js";

@Module({
  imports: [
    MongooseModule.forFeature([
      { name: CAPITAL_ALLOCATION_MODEL, schema: CapitalAllocationSchema },
    ]),
  ],
  providers: [CapitalAllocationService],
  exports: [CapitalAllocationService],
})
export class CapitalModule {}
