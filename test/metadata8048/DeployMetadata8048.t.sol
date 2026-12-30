// SPDX-License-Identifier: MIT
pragma solidity 0.8.33;

import { Test } from "forge-std/src/Test.sol";
import { DeployMetadata8048 } from "../../script/DeployMetadata8048.s.sol";
import { NormiesRenderer8048 } from "../../src/NormiesRenderer8048.sol";
import { INormiesRenderer } from "../../src/interfaces/INormiesRenderer.sol";
import { MockArtRenderer } from "./NormiesRenderer8048.t.sol";

contract MockNormiesSlot {
    address public rendererContract;

    function setRendererContract(address renderer) external {
        rendererContract = renderer;
    }
}

/// @notice The check that runs before a wrapper's Safe call is signed and executed.
contract DeployMetadata8048Test is Test {
    DeployMetadata8048 script;
    MockNormiesSlot normies;
    address v6;
    address v7;
    address wrapperV6;
    address wrapperV7;

    function setUp() public {
        script = new DeployMetadata8048();
        normies = new MockNormiesSlot();
        v6 = address(new MockArtRenderer());
        v7 = address(new MockArtRenderer());
        wrapperV6 = address(new NormiesRenderer8048(INormiesRenderer(v6), address(0x8048)));
        wrapperV7 = address(new NormiesRenderer8048(INormiesRenderer(v7), address(0x8048)));
        normies.setRendererContract(v6);
    }

    function test_artRendererLooksThroughAWrapper() public {
        assertEq(script.artRenderer(v6), v6);
        assertEq(script.artRenderer(wrapperV6), v6);
        assertEq(script.artRenderer(makeAddr("no code")), makeAddr("no code"));
    }

    function test_acceptsAWrapperAroundTheLiveArt() public {
        script.checkWrapper(address(normies), wrapperV6, address(0));
        // Also when a wrapper around it is live already: only the metadata contract changes then.
        normies.setRendererContract(wrapperV6);
        script.checkWrapper(address(normies), wrapperV6, address(0));
    }

    function test_refusesAWrapperWithAnOlderRenderer() public {
        normies.setRendererContract(v7);
        bytes memory wrong =
            bytes(string.concat("the wrapper holds renderer ", vm.toString(v6), ", expected ", vm.toString(v7)));
        vm.expectRevert(wrong);
        script.checkWrapper(address(normies), wrapperV6, address(0));
        normies.setRendererContract(wrapperV7);
        vm.expectRevert(wrong);
        script.checkWrapper(address(normies), wrapperV6, address(0));
    }

    function test_anIntendedArtChangeIsNamed() public {
        vm.expectRevert();
        script.checkWrapper(address(normies), wrapperV7, address(0));
        script.checkWrapper(address(normies), wrapperV7, v7);
    }

    function test_refusesAnArtRendererOnItsOwn() public {
        vm.expectRevert("not a NormiesRenderer8048 wrapper");
        script.checkWrapper(address(normies), v6, address(0));
    }
}
