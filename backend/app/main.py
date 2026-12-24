"""FastAPI application entry point for SPY / QQQ Quant System."""

from __future__ import annotations

from contextlib import asynccontextmanager

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from app.api.alpaca import alpaca_session, router as alpaca_router
from app.api.market import market_provider, router as market_router


@asynccontextmanager
async def lifespan(_app: FastAPI):
    yield
    await market_provider.aclose()
    await alpaca_session.disconnect()


app = FastAPI(
    title="SPY / QQQ 量化交易与实时行情 API",
    version="0.1.0",
    lifespan=lifespan,
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=[
        "http://localhost:5173",
        "http://127.0.0.1:5173",
        "http://localhost:3000",
        "http://127.0.0.1:3000",
    ],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

app.include_router(market_router)
app.include_router(alpaca_router)
