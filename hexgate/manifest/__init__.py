"""Agent manifest: the SDK-side registration contract (models + builder).

Consumed by the SDK public API and by the ``hexgate register`` CLI
(``hexgate.cli.register``), which posts a built manifest to the platform.
"""

from hexgate.manifest.attributes import (
    attach_attributes_schema,
    read_attributes_schema,
)
from hexgate.manifest.builder import create_manifest
from hexgate.manifest.models import (
    AgentFramework,
    AgentManifest,
    AttributeSpec,
    AttributesSchema,
    GuardManifest,
    InputProperty,
    InputSchema,
    SkillDefinition,
    SkillResources,
    ToolDefinition,
)

__all__ = [
    "AgentFramework",
    "AgentManifest",
    "AttributeSpec",
    "AttributesSchema",
    "GuardManifest",
    "InputProperty",
    "InputSchema",
    "SkillDefinition",
    "SkillResources",
    "ToolDefinition",
    "attach_attributes_schema",
    "create_manifest",
    "read_attributes_schema",
]
