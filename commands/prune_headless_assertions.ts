import { BaseCommand } from '@adonisjs/core/ace'
import HeadlessRepository from '#modules/headless/repositories/headless_repository'
export default class extends BaseCommand {
  static commandName = 'telemed:prune-assertions'
  static description = 'Remove expired assertion replay markers after a safety window'
  static options = { startApp: true }
  async run() {
    await new HeadlessRepository().pruneNonces()
    this.logger.success('Expired assertion markers pruned')
  }
}
