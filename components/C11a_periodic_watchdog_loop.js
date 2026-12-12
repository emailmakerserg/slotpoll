// components/C11a_periodic_watchdog_loop.js — background periodic ticker built on clock.timerAt

class PeriodicWatchdogLoop {
  constructor({ clock, intervalMs, onTick, onError = null } = {}) {
    if (!clock) throw new Error('PeriodicWatchdogLoop: clock capability is required');
    if (!Number.isFinite(intervalMs) || intervalMs <= 0) throw new Error('PeriodicWatchdogLoop: intervalMs must be > 0');
    if (typeof onTick !== 'function') throw new Error('PeriodicWatchdogLoop: onTick capability is required');
    this.clock = clock;
    this.intervalMs = intervalMs;
    this.onTick = onTick;
    this.onError = onError;
    this.running = false;
    this.ticks = 0;
    this.errors = 0;
    this._timer = null;
    this._stopResolve = null;
    this._runPromise = null;
  }

  explain() {
    return Object.freeze({
      running: this.running,
      ticks: this.ticks,
      errors: this.errors,
    });
  }

  start() {
    if (this.running) return this;
    this.running = true;
    this._runPromise = this._loop();
    return this;
  }

  async stop() {
    if (!this.running) return;
    this.running = false;
    if (this._timer) {
      this._timer.cancel();
      this._timer = null;
    }
    if (this._stopResolve) {
      this._stopResolve();
      this._stopResolve = null;
    }
    const p = this._runPromise;
    this._runPromise = null;
    if (p) await p;
  }

  async _loop() {
    while (this.running) {
      const slept = await this._sleep(this.intervalMs);
      if (!slept || !this.running) break;
      try {
        this.ticks += 1;
        await this.onTick(this.clock.nowMs());
      } catch (err) {
        this.errors += 1;
        if (this.onError) {
          try {
            this.onError(err);
          } catch {
            // observer errors must not crash the watchdog loop
          }
        }
      }
    }
  }

  _sleep(ms) {
    if (!this.running) return Promise.resolve(false);
    const timer = this.clock.timerAt(this.clock.nowMs() + ms);
    this._timer = timer;
    return new Promise(resolve => {
      let done = false;
      const finish = ok => {
        if (done) return;
        done = true;
        if (this._timer === timer) this._timer = null;
        this._stopResolve = null;
        resolve(ok);
      };
      this._stopResolve = () => {
        timer.cancel();
        finish(false);
      };
      timer.fired.then(() => finish(true));
    });
  }
}

module.exports = { PeriodicWatchdogLoop };
