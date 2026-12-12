import { Module } from '@nestjs/common'
import { PlatformModule } from './platform/platform.module'
import { moduleImplementations } from './modules/index'
import { DemoSeedService } from './demo/seed.service'

/**
 * The whole application. Adding a module changes exactly one file: the module
 * list in `./modules/index.ts`. Nothing here needs to know what modules exist.
 *
 * `DemoSeedService` is registered here rather than inside a module on purpose:
 * it writes the demo rows of three of them (packages, content, settings), and a
 * module that seeded another module's tables would break the rule that a module
 * can be deleted on its own. The composition root is where cross-module work
 * belongs — and it is why `scripts/check-module-boundaries.mjs` has nothing to
 * complain about.
 */
@Module({
  imports: [PlatformModule, ...moduleImplementations],
  providers: [DemoSeedService],
})
export class AppModule {}
