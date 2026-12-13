<?php
declare(strict_types=1);

namespace Lab2;

final class PrivateConfig
{
    public static function path(string $file): string
    {
        $directory = getenv('LAB3_BACKEND_CONFIG_DIR');
        return ($directory === false || $directory === '' ? dirname(__DIR__) . '/config' : $directory) . '/' . $file;
    }
}
