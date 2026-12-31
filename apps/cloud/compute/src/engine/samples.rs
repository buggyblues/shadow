//! Read only a reconciled native guest's unified cgroup. Missing counters,
//! a changed container or the first interval produce no reading.
use super::*;
use std::{collections::HashMap, path::Path};

#[derive(Default)]
pub struct Sampler {
    last: Option<Instant>,
    counters: HashMap<String, (Instant, u64)>,
}
fn read_at(path: &Path) -> Option<(u64, u64, u64)> {
    let cpu = fs::read_to_string(path.join("cpu.stat"))
        .ok()?
        .lines()
        .find_map(|s| s.strip_prefix("usage_usec "))?
        .parse()
        .ok()?;
    let gauge = |name: &str| {
        fs::read_to_string(path.join(name))
            .ok()?
            .trim()
            .parse::<u64>()
            .ok()
    };
    Some((cpu, gauge("memory.current")?, gauge("pids.current")?))
}
fn rate(usage: u64, before: u64, elapsed: Duration) -> Option<u64> {
    let micros = elapsed.as_micros();
    if !(500_000..=4_000_000).contains(&micros) {
        return None;
    }
    let used = u128::from(usage.checked_sub(before)?) * 1000;
    u64::try_from((used + micros / 2) / micros).ok()
}
impl Sampler {
    pub fn collect(&mut self, work: &[Work], checked: &HashMap<String, Instant>) -> Vec<Value> {
        if self
            .last
            .is_some_and(|mark| mark.elapsed() < Duration::from_secs(1))
        {
            return Vec::new();
        }
        let now = Instant::now();
        self.last = Some(now);
        let mut rows = Vec::new();
        let mut next = HashMap::new();
        for w in work
            .iter()
            .filter(|w| w.state == "ready" && w.service.is_none() && checked.contains_key(&w.tag()))
        {
            let Some(cid) = w.cid.as_ref().filter(|id| is_digest(id)) else {
                continue;
            };
            let Some((cpu, bytes, pids)) =
                cgroup_paths(cid).iter().find_map(|p| read_at(Path::new(p)))
            else {
                continue;
            };
            next.insert(cid.clone(), (now, cpu));
            let Some(&(start, initial)) = self.counters.get(cid) else {
                continue;
            };
            let elapsed = now.duration_since(start);
            if let Some(used) = rate(cpu, initial, elapsed) {
                rows.push(
                    json!({"computer":w.id,"gen":w.gen,"cid":cid,"cpuMilli":used,
                    "memoryBytes":bytes,"processes":pids,"intervalMs":elapsed.as_millis() as u64}),
                );
            }
        }
        self.counters = next;
        rows
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn one_core_is_one_thousand_millicores() {
        assert_eq!(rate(2_500_000, 500_000, Duration::from_secs(2)), Some(1000));
        assert_eq!(
            rate(700_000, 500_000, Duration::from_millis(1250)),
            Some(160)
        );
        assert_eq!(rate(10, 20, Duration::from_secs(1)), None);
        assert_eq!(rate(10, 10, Duration::ZERO), None);
        assert_eq!(rate(30, 10, Duration::from_secs(10)), None);
    }
}
