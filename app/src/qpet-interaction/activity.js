const front = Math.PI;
const delays = { quiet: [45, 120], normal: [8, 20], active: [2, 5] };
const pick = list => list[Math.floor(Math.random() * list.length)];
const turn = (yaw, seconds = 0.4) => ({ yaw, seconds });
const clip = name => ({ name });
const wait = seconds => ({ seconds });

function stationary(kind) {
  switch (kind) {
    case 'march': return [turn(front), clip('walk'), clip('walk')];
    case 'talk': return [turn(front), clip(pick(['talk_1', 'talk_2']))];
    case 'look': {
      const angle = pick([-0.8, 0.8]);
      return [turn(front + angle), wait(0.65), turn(front - angle, 0.7), wait(0.65), turn(front)];
    }
    case 'spin': return [{ spin: pick([-1, 1]) * 2 * Math.PI, seconds: 1.8 }, turn(front)];
    case 'combat': return [turn(front), ...['aim_start', 'aim_idle', 'shot', 'shot', 'aim_end'].map(clip)];
    default: return [];
  }
}

export function createActivity(pack, rotation, host, config) {
  let queue = [];
  let step = null;
  let generation = 0;
  let talking = false;
  const restName = () => talking ? 'talk_1' : pack.base;
  function rest(force = false) {
    if (force || pack.current !== restName() || pack.finished) pack.play(restName(), talking);
  }
  const recovery = () => config.roaming.activity === 'active' ? 1.5 : 3;
  let cooldown = config.roaming.activity === 'active' ? 2 : 4;
  let previous;

  function interrupt(delay = recovery()) {
    cooldown = delay;
    if (!step) return;
    generation++;
    const wasClip = !!step.name;
    if (step.dx) host.stopWalk();
    step = null;
    queue = [];
    rest(wasClip);
    rotation.y = front;
  }

  // 主进程只接收行程的起点命令和取消命令。迟到的结果不能恢复已中断的行程。
  function pending(promise, done) {
    const id = generation;
    promise.then(value => {
      if (id === generation) done(value);
    }).catch(err => {
      if (id === generation) interrupt();
      console.warn('[Q版互动]', err);
    });
  }

  function advance() {
    step = queue.shift();
    if (!step) {
      const [min, max] = delays[config.roaming.activity] || delays.normal;
      cooldown = min + Math.random() * (max - min);
      rest();
      return;
    }
    step.elapsed = 0;
    if (step.dx) {
      pack.play(step.action, true);
      pending(host.walk(step.dx, step.action), ok => ok ? advance() : interrupt());
    } else if (step.name) {
      if (!pack.play(step.name, false, true)) interrupt();
    } else {
      rest();
      step.from = rotation.y;
      const difference = (step.yaw ?? step.from) - step.from;
      step.delta = step.spin ?? Math.atan2(Math.sin(difference), Math.cos(difference));
    }
  }

  function choose(stationaryOnly) {
    const { roaming: roam, randomAction: random } = config;
    const canTravel = !stationaryOnly && roam.enabled && (roam.walk || roam.allowRun);
    const options = random.enabled ? ['march', 'talk', 'look', 'spin', 'combat'].filter(k => random[k]) : [];
    if (canTravel && (!options.length || Math.random() < 0.6)) {
      step = { planning: true };
      pending(host.planWalk(), plan => {
        if (!plan) {
          queue = stationary(pick(options));
        } else {
          const { dx, action } = plan;
          const yaw = front + (roam.autoTurn ? Math.sign(dx) * Math.PI / 2 : 0);
          queue = [turn(yaw), plan, turn(front)];
          if (action === 'walk' && Math.abs(dx) > 260 && options.includes('march') && Math.random() < 0.25) {
            const first = Math.trunc(dx / 2);
            queue = [turn(yaw), { dx: first, action }, ...stationary('march'),
              turn(yaw), { dx: dx - first, action }, turn(front)];
          }
        }
        advance();
      });
    } else {
      previous = pick(options.length > 1 ? options.filter(k => k !== previous) : options);
      queue = stationary(previous);
      advance();
    }
  }

  function shortestAngleDelta(from, to) {
    return ((to - from + Math.PI) % (Math.PI * 2) + Math.PI * 2) % (Math.PI * 2) - Math.PI;
  }

  function faceFrontSmooth(seconds = 0.45) {
    cooldown = recovery();
    generation++;
    const wasClip = !!(step && step.name);
    if (step && step.dx) host.stopWalk();
    queue = [];
    const delta = shortestAngleDelta(rotation.y, front);
    if (Math.abs(delta) <= 0.02) {
      step = null;
      rotation.y = front;
      rest(wasClip);
      return;
    }
    rest(wasClip);
    step = {
      yaw: front,
      seconds: Math.max(0.15, seconds),
      from: rotation.y,
      delta,
      elapsed: 0,
      softTurn: true,
    };
  }

  function update(dt, blocked, hovered, stationaryOnly = false) {
    // 若正在柔和转身面向用户（例如听到说话思考中），即使 blocked 也要播完这段顺滑转身，绝不突变
    if (step?.softTurn) {
      step.elapsed += dt;
      const t = Math.min(1, step.elapsed / step.seconds);
      rotation.y = step.from + step.delta * t * t * (3 - 2 * t);
      if (t >= 1) {
        rotation.y = front;
        step = null;
      }
      return;
    }
    if (blocked || (hovered && config.roaming.pauseOnHover)) {
      interrupt(recovery());
      return;
    }
    // 聊天面板跟随窗口，打开时中断走跑和待执行的行程，保留原地动作。
    if (stationaryOnly && (step?.planning || step?.dx || queue.some(item => item.dx))) interrupt();
    if (!step) {
      if ((stationaryOnly || !config.roaming.enabled) && !config.randomAction.enabled) return;
      if (pack.current !== restName()) {
        cooldown = recovery();
        return;
      }
      cooldown -= dt;
      if (cooldown <= 0) choose(stationaryOnly);
      return;
    }
    if (step.planning || step.dx) return;
    if (step.name) {
      if (pack.finished) advance();
      return;
    }
    step.elapsed += dt;
    const t = Math.min(1, step.elapsed / step.seconds);
    rotation.y = step.from + step.delta * t * t * (3 - 2 * t);
    if (t === 1) {
      if (step.yaw !== undefined) rotation.y = step.yaw;
      advance();
    }
  }
  return {
    update, interrupt, faceFrontSmooth,
    // 对话切换只更新原地动作之间的待机姿势，不反复重置计时。
    setTalking(value) {
      const changed = talking !== value;
      talking = value;
      if (step?.softTurn) {
        rest(changed);
        return;
      }
      if (step?.planning || step?.dx || queue.some(item => item.dx)) interrupt();
      if (!step?.name) rest(changed);
      if (config.roaming.activity !== 'quiet') cooldown = Math.min(cooldown, recovery());
    },
    configure(value) { config = value; interrupt(); },
  };
}
