from unittest.mock import MagicMock, patch

from backend.sim import montecarlo


def test_create_pool_respects_configured_worker_limit(monkeypatch):
    monkeypatch.setattr(montecarlo, "_POOL", None)
    monkeypatch.setattr(montecarlo, "_POOL_WORKERS", None)
    monkeypatch.setenv("TP_MC_WORKERS", "2")
    pool = MagicMock()

    with patch.object(montecarlo, "ProcessPoolExecutor", return_value=pool) as executor:
        assert montecarlo.create_pool(warm=False) is pool

    executor.assert_called_once_with(max_workers=2, initializer=montecarlo._init_worker_env)
    assert montecarlo._POOL_WORKERS == 2
    montecarlo.shutdown_pool()


def test_explicit_pool_worker_count_overrides_environment(monkeypatch):
    monkeypatch.setattr(montecarlo, "_POOL", None)
    monkeypatch.setattr(montecarlo, "_POOL_WORKERS", None)
    monkeypatch.setenv("TP_MC_WORKERS", "2")
    pool = MagicMock()

    with patch.object(montecarlo, "ProcessPoolExecutor", return_value=pool) as executor:
        assert montecarlo.create_pool(max_workers=3, warm=False) is pool

    executor.assert_called_once_with(max_workers=3, initializer=montecarlo._init_worker_env)
    assert montecarlo._POOL_WORKERS == 3
    montecarlo.shutdown_pool()
