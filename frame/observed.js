// frame/observed.js — execution wrapper that mirrors work step lifecycle into ProcessTree
class Observed {
  constructor(step, { nodeType, title = () => nodeType, show = () => ({}) }) { Object.assign(this, { step, nodeType, title, show }); }
  instance() { return new Observed(this.step.instance ? this.step.instance() : this.step, this); }
  async run(input, ctx) {
    const node = ctx.parentNode.child({ nodeType: this.nodeType, title: this.title(input) });
    node.start();
    try {
      const result = await this.step.run(input, { ...ctx, parentNode: node });
      if (result?.skipped) node.cancel({ reason: result.reason }); else node.complete(this.show(result));
      return result;
    } catch (error) { node.fail(error); throw error; }
  }
}

module.exports = { Observed };
