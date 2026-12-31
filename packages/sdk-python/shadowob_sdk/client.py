"""Shadow REST client composed from the service domains."""

from .rest.identity import IdentityMethods
from .rest.bots import BotsMethods
from .rest.community import CommunityMethods
from .rest.applications import ApplicationsMethods
from .rest.storage import StorageMethods
from .rest.commerce import CommerceMethods
from .rest.billing import BillingMethods
from .rest.compute import ComputeMethods


class ShadowClient(
    IdentityMethods,
    BotsMethods,
    CommunityMethods,
    ApplicationsMethods,
    StorageMethods,
    CommerceMethods,
    BillingMethods,
    ComputeMethods,
):
    """Typed synchronous REST client using one HTTP session per instance."""
