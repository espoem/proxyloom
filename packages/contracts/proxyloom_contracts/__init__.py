"""Contracts shared by proxyloom and its consumers. Pydantic models here are the only source."""

from proxyloom_contracts.cloudevent import CloudEvent

__all__ = ["CloudEvent"]
