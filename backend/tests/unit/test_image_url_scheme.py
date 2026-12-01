"""12/01 review M5: a non-http(s) image_url must never reach the SDK's local-file upload (server-side file read)."""
from unittest.mock import MagicMock

import pytest
from fastapi.testclient import TestClient

from app.api.v1.facebook import get_facebook_service
from app.core import deps
from app.main import app
from app.services.facebook_service import FacebookService

client = TestClient(app, raise_server_exceptions=False)   # no context manager -> startup (DB connect) never runs

BAD = ["/etc/hostname", "file:///etc/passwd", "../../app/.env", "ftp://example.com/a.png", "  /etc/passwd", "C:\\Windows\\win.ini"]


class FakeUser:
    id = "u-test"
    is_active = True
    is_superuser = True

    def has_permission(self, name):
        return True

    def allowed_account_ids(self):
        return None


class ExplodingDb:
    """Any use of the database fails the test: validation must happen before a launch row is written."""
    def __getattr__(self, name):
        raise AssertionError(f"db.{name} touched before image_url was validated")


@pytest.fixture
def service():
    svc = MagicMock()
    app.dependency_overrides[deps.get_current_active_user] = lambda: FakeUser()
    app.dependency_overrides[get_facebook_service] = lambda: svc
    app.dependency_overrides[deps.get_db] = lambda: ExplodingDb()
    yield svc
    app.dependency_overrides.clear()


@pytest.mark.parametrize("bad", BAD)
def test_upload_image_route_rejects_non_http_urls(service, bad):
    r = client.post("/api/v1/facebook/upload-image", json={"image_url": bad})
    assert r.status_code == 400 and "http" in r.text
    service.upload_image.assert_not_called()


@pytest.mark.parametrize("bad", BAD)
def test_push_to_meta_rejects_non_http_urls_before_touching_the_database(service, bad):
    r = client.post("/api/v1/facebook/push-to-meta", json={
        "adset_id": "1", "request_id": "r1", "image_url": bad, "page_id": "p", "headline": "h", "body_copy": "b",
        "website_url": "https://example.com", "status": "PAUSED",
    })
    assert r.status_code == 400 and "http" in r.text, r.text
    service.upload_image.assert_not_called()


def test_upload_image_route_still_accepts_https(service):
    service.upload_image.return_value = "hash123"
    r = client.post("/api/v1/facebook/upload-image", json={"image_url": "https://img.example.com/a.png"})
    assert r.status_code == 200 and r.json() == {"image_hash": "hash123"}


@pytest.mark.parametrize("bad", BAD)
def test_service_refuses_local_paths_even_if_a_caller_forgets(bad):
    svc = FacebookService.__new__(FacebookService)
    svc._get_account = lambda *_a, **_k: MagicMock()
    with pytest.raises(ValueError):
        svc.upload_image(bad, "act_1")
