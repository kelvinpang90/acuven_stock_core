"""定时任务跳过一轮（契约 8.6 第 4 条、8.5 stale 第 3 条）。

作业函数返回 SKIPPED 的一轮既不记正常结束也不记失败；其他返回值照旧算正常结束。
任务先 start（线程活着，首次等待很长、不会自己跑），再直接调 run_once 控制每一轮。
"""

import time
from collections.abc import Callable, Iterator

import pytest

from app.domain.periodic import FAILED, SKIPPED, SUCCEEDED, is_stale
from app.services.periodic import PeriodicTask, TaskState

INTERVAL = 60.0
GRACE = 300.0


class Job:
    """每一轮返回 result，或在 error 不为 None 时抛出它。"""

    def __init__(self) -> None:
        self.result: object = None
        self.error: Exception | None = None
        self.calls = 0

    def __call__(self) -> object:
        self.calls += 1
        if self.error is not None:
            raise self.error
        return self.result


@pytest.fixture
def started() -> Iterator[Callable[[Job], PeriodicTask]]:
    tasks: list[PeriodicTask] = []

    def start(job: Job) -> PeriodicTask:
        task = PeriodicTask("skip-test", job, interval=INTERVAL, first_delay=3600)
        task.start()
        tasks.append(task)
        return task

    try:
        yield start
    finally:
        for task in tasks:
            task.stop()


def state_of(task: PeriodicTask, now: float) -> TaskState:
    state = task.state(now)
    assert state.stale == is_stale(
        alive=state.alive,
        interval=task.interval,
        first_delay=task.first_delay,
        started_at=state.started_at,
        last_success_at=state.last_success_monotonic,
        last_outcome=state.last_outcome,
        now=now,
    )
    return state


def test_a_skipped_round_keeps_the_last_success_and_outcome(started):
    job = Job()
    task = started(job)
    task.run_once()
    before = task.state()
    assert before.last_outcome == SUCCEEDED
    assert before.last_success_monotonic is not None

    job.result = SKIPPED
    for _ in range(3):
        task.run_once()
    after = task.state()
    assert job.calls == 4
    assert after.last_outcome == SUCCEEDED
    assert after.last_success_monotonic == before.last_success_monotonic
    assert after.last_success_at == before.last_success_at
    assert after.last_failure_at is None


def test_consecutive_skips_become_stale_after_two_intervals_and_grace(started):
    job = Job()
    task = started(job)
    task.run_once()
    last_success = task.state().last_success_monotonic

    job.result = SKIPPED
    task.run_once()
    limit = last_success + 2 * INTERVAL + GRACE
    assert not state_of(task, limit - 1).stale
    # 跳过的一轮不推后最近一次正常结束的时间：过了界限即 stale。
    task.run_once()
    assert state_of(task, limit + 1).stale
    assert task.state().last_success_monotonic == last_success


def test_skips_without_any_success_count_from_the_first_due_run(started):
    job = Job()
    job.result = SKIPPED
    task = started(job)
    task.run_once()
    task.run_once()
    state = task.state()
    assert state.last_outcome is None
    assert state.last_success_at is None
    assert state.last_failure_at is None
    limit = state.started_at + task.first_delay + 2 * INTERVAL + GRACE
    assert not state_of(task, limit - 1).stale
    assert state_of(task, limit + 1).stale


def test_a_skip_after_a_failure_keeps_the_failure(started):
    job = Job()
    job.error = RuntimeError("database went away")
    task = started(job)
    task.run_once()
    failed = task.state()
    assert failed.last_outcome == FAILED

    job.error = None
    job.result = SKIPPED
    task.run_once()
    state = task.state()
    assert state.last_outcome == FAILED
    assert state.last_failure_at == failed.last_failure_at
    assert state.last_success_at is None
    assert state_of(task, time.monotonic()).stale


@pytest.mark.parametrize("result", [None, 0, "done", "SKIPPED"])
def test_other_return_values_still_count_as_a_success(started, result):
    job = Job()
    job.result = result
    task = started(job)
    task.run_once()
    state = task.state()
    assert state.last_outcome == SUCCEEDED
    assert state.last_success_monotonic is not None
    assert state.last_success_at is not None
    assert not state_of(task, time.monotonic()).stale


def test_the_thread_keeps_running_while_every_round_skips():
    job = Job()
    job.result = SKIPPED
    task = PeriodicTask("skip-thread", job, interval=0.01, first_delay=0)
    task.start()
    try:
        deadline = time.monotonic() + 5
        while job.calls < 3:
            assert time.monotonic() < deadline, "the task did not run three times"
            time.sleep(0.01)
        assert task.is_alive()
        state = task.state()
        assert state.last_outcome is None
        assert state.last_success_at is None
        assert state.last_failure_at is None
    finally:
        task.stop()
    assert not task.is_alive()
