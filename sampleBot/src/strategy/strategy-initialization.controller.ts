import { Controller, Get, HttpCode, Param, Post } from "@nestjs/common";
import { StrategyInitializationService } from "./strategy-initialization.service.js";

@Controller("bots")
export class StrategyInitializationController {
  constructor(private readonly initialization: StrategyInitializationService) {}

  @Get(":name/strategy/catalog")
  catalog(@Param("name") name: string) {
    return this.initialization.catalog(name);
  }

  @Post(":name/strategy/initialization")
  @HttpCode(200)
  initialize(@Param("name") name: string) {
    return this.initialization.simulate(name);
  }
}
